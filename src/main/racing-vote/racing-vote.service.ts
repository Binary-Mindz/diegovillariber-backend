import { PrismaService } from '@/common/prisma/prisma.service';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from 'generated/prisma/client';
import {
  CreateRacingVoteDto,
  RacingVoteTargetType,
} from './dto/create-racing-vote.dto';
import {
  RacingVoteHistoryDto,
  TimeFrameFilter,
} from './dto/racing-vote-history.dto';

@Injectable()
export class RacingVoteService {
  private readonly DAILY_LIMIT = 5;
  private readonly DEFAULT_POINT = 5;

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Asia/Dhaka (UTC+6) টাইমজোন অনুযায়ী আজকের দিনের শুরু এবং শেষ সময় বের করার নিখুঁত লজিক
   */
  private getDhakaDayRange() {
    const now = new Date();

    // বর্তমান UTC সময়কে ঢাকা সময়ে রূপান্তর করে বছর, মাস ও দিন বের করা
    const dhakaString = now.toLocaleString('en-US', { timeZone: 'Asia/Dhaka' });
    const dhakaDateStr = new Date(dhakaString);

    // ঢাকার আজকের দিনের শুরু (00:00:00.000)
    const startLocal = new Date(
      dhakaDateStr.getFullYear(),
      dhakaDateStr.getMonth(),
      dhakaDateStr.getDate(),
      0,
      0,
      0,
      0,
    );

    // ঢাকার আজকের দিনের শেষ (23:59:59.999)
    const endLocal = new Date(
      dhakaDateStr.getFullYear(),
      dhakaDateStr.getMonth(),
      dhakaDateStr.getDate(),
      23,
      59,
      59,
      999,
    );

    // ঢাকা যেহেতু UTC+6, তাই UTC তে কনভার্ট করতে ৬ ঘণ্টা (২১৬০০০০০ মি.সে.) বিয়োগ করতে হবে
    const dhakaOffsetMs = 6 * 60 * 60 * 1000;
    const startUtc = new Date(startLocal.getTime() - dhakaOffsetMs);
    const endUtc = new Date(endLocal.getTime() - dhakaOffsetMs);

    return { startUtc, endUtc };
  }

  async createVote(voterId: string, dto: CreateRacingVoteDto) {
    const { startUtc, endUtc } = this.getDhakaDayRange();

    // ১. দৈনিক মোট ৫টি ভোটের লিমিট চেক (ইউজার + পোস্ট মিলিয়ে)
    const todayVoteCount = await this.prisma.racingVote.count({
      where: {
        voterId,
        createdAt: {
          gte: startUtc,
          lte: endUtc,
        },
      },
    });

    if (todayVoteCount >= this.DAILY_LIMIT) {
      throw new BadRequestException(
        `You can vote maximum ${this.DAILY_LIMIT} times in a day`,
      );
    }

    // ==========================================
    // TARGET TYPE: USER
    // ==========================================
    if (dto.targetType === RacingVoteTargetType.USER) {
      if (!dto.targetUserId) {
        throw new BadRequestException('targetUserId is required');
      }

      if (dto.targetUserId === voterId) {
        throw new BadRequestException('You cannot vote for yourself');
      }

      const targetUser = await this.prisma.user.findUnique({
        where: { id: dto.targetUserId },
        select: {
          id: true,
          email: true,
          totalPoints: true,
          totalVote: true,
        },
      });

      if (!targetUser) {
        throw new NotFoundException('Target user not found');
      }

      // লাইফটাইম চেক: এই ইউজারকে আগে কখনো ভোট দিয়েছে কিনা
      const alreadyVotedForSameUser = await this.prisma.racingVote.findFirst({
        where: {
          voterId,
          targetUserId: dto.targetUserId,
        },
      });

      if (alreadyVotedForSameUser) {
        throw new BadRequestException('You already voted for this user');
      }

      return this.prisma.$transaction(async (tx) => {
        const vote = await tx.racingVote.create({
          data: {
            voterId,
            targetUserId: dto.targetUserId,
            point: this.DEFAULT_POINT,
          },
          include: {
            voter: { select: { id: true, email: true } },
            targetUser: {
              select: {
                id: true,
                email: true,
                totalPoints: true,
                totalVote: true,
              },
            },
          },
        });

        const updatedUser = await tx.user.update({
          where: { id: dto.targetUserId },
          data: {
            totalPoints: { increment: this.DEFAULT_POINT },
            totalVote: { increment: 1 },
          },
          select: { id: true, totalPoints: true, totalVote: true },
        });

        const remainingVotes = this.DAILY_LIMIT - (todayVoteCount + 1);

        return {
          vote,
          targetType: dto.targetType,
          pointsAdded: this.DEFAULT_POINT,
          userTotalVote: updatedUser.totalVote,
          userTotalPoints: updatedUser.totalPoints,
          remainingVotesToday: remainingVotes,
        };
      });
    }

    // ==========================================
    // TARGET TYPE: POST (পরিবর্তিত অংশ)
    // ==========================================
    if (dto.targetType === RacingVoteTargetType.POST) {
      if (!dto.postId) {
        throw new BadRequestException('postId is required');
      }

      const post = await this.prisma.post.findUnique({
        where: { id: dto.postId },
        select: {
          id: true,
          userId: true,
          point: true,
          racingVote: true,
        },
      });

      if (!post) {
        throw new NotFoundException('Post not found');
      }

      if (post.userId === voterId) {
        throw new BadRequestException('You cannot vote for your own post');
      }

      // পরিবর্তন: টাইম ফিল্টারিং (createdAt) বাদ দিয়ে লাইফটাইম চেক করা হয়েছে
      const alreadyVotedForSamePost = await this.prisma.racingVote.findFirst({
        where: {
          voterId,
          postId: dto.postId,
        },
      });

      if (alreadyVotedForSamePost) {
        throw new BadRequestException(
          'You have already voted for this post. You cannot vote for the same post again.',
        );
      }

      return this.prisma.$transaction(async (tx) => {
        const vote = await tx.racingVote.create({
          data: {
            voterId,
            postId: dto.postId,
            point: this.DEFAULT_POINT,
          },
          include: {
            voter: { select: { id: true, email: true } },
            post: {
              select: { id: true, userId: true, point: true, racingVote: true },
            },
          },
        });

        const updatedPost = await tx.post.update({
          where: { id: dto.postId },
          data: {
            point: { increment: this.DEFAULT_POINT },
            racingVote: { increment: 1 },
          },
          select: { id: true, point: true, racingVote: true },
        });

        await tx.user.update({
          where: { id: post.userId },
          data: {
            totalPoints: { increment: this.DEFAULT_POINT },
          },
        });

        const remainingVotes = this.DAILY_LIMIT - (todayVoteCount + 1);

        return {
          vote,
          targetType: dto.targetType,
          pointsAddedToPost: this.DEFAULT_POINT,
          pointsAddedToPostOwner: this.DEFAULT_POINT,
          postRacingVoteCount: updatedPost.racingVote,
          postTotalPoint: updatedPost.point,
          remainingVotesToday: remainingVotes,
        };
      });
    }

    throw new BadRequestException('Invalid target type');
  }

  async myVoteHistory(voterId: string, query: RacingVoteHistoryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 10;
    const skip = (page - 1) * limit;

    let startDate: Date | null = null;
    const now = new Date();

    if (query.timeFrame && query.timeFrame !== TimeFrameFilter.ALL) {
      startDate = new Date();

      if (query.timeFrame === TimeFrameFilter.DAY) {
        startDate.setDate(now.getDate() - 1);
      } else if (query.timeFrame === TimeFrameFilter.WEEK) {
        startDate.setDate(now.getDate() - 7);
      } else if (query.timeFrame === TimeFrameFilter.MONTH) {
        startDate.setMonth(now.getMonth() - 1);
      } else if (query.timeFrame === TimeFrameFilter.YEAR) {
        startDate.setFullYear(now.getFullYear() - 1);
      }
    }

    const where: Prisma.RacingVoteWhereInput = {
      voterId,
      ...(startDate && {
        createdAt: {
          gte: startDate,
        },
      }),
      ...(query.targetType === RacingVoteTargetType.USER && {
        targetUserId: {
          not: null,
        },
      }),
      ...(query.targetType === RacingVoteTargetType.POST && {
        postId: {
          not: null,
        },
      }),
    };

    // Aggregate POST votes by post owner's userId
    if (query.targetType === RacingVoteTargetType.POST) {
      const votes = await this.prisma.racingVote.findMany({
        where,
        orderBy: {
          createdAt: 'desc',
        },
        include: {
          post: {
            select: {
              id: true,
              userId: true,
              point: true,
              racingVote: true,
              caption: true,
              mediaUrl: true,
              user: {
                select: {
                  id: true,
                  email: true,
                  profile: {
                    select: {
                      id: true,
                      profileName: true,
                      imageUrl: true,
                    },
                    take: 1,
                  },
                },
              },
            },
          },
        },
      });

      const grouped = new Map<
        string,
        {
          user: any;
          totalPoints: number;
          totalVotes: number;
          posts: {
            id: string;
            caption: string | null;
            mediaUrl: string[];
            point: number;
            racingVote: number;
          }[];
        }
      >();

      for (const vote of votes) {
        if (!vote.post) continue;

        const ownerId = vote.post.userId;

        if (!grouped.has(ownerId)) {
          grouped.set(ownerId, {
            user: vote.post.user,
            totalPoints: 0,
            totalVotes: 0,
            posts: [],
          });
        }

        const item = grouped.get(ownerId)!;

        item.totalPoints += vote.point;
        item.totalVotes += 1;

        const alreadyExists = item.posts.some((p) => p.id === vote.post!.id);

        if (!alreadyExists) {
          item.posts.push({
            id: vote.post.id,
            caption: vote.post.caption,
            mediaUrl: vote.post.mediaUrl,
            point: vote.post.point,
            racingVote: vote.post.racingVote,
          });
        }
      }

      const data = Array.from(grouped.values()).sort(
        (a, b) => b.totalPoints - a.totalPoints,
      );

      const paginated = data.slice(skip, skip + limit);

      return {
        data: paginated,
        meta: {
          page,
          limit,
          total: data.length,
          totalPages: Math.ceil(data.length / limit),
        },
      };
    }

    /**
     * Existing USER logic
     */
    const [votes, total] = await Promise.all([
      this.prisma.racingVote.findMany({
        where,
        skip,
        take: limit,
        orderBy: {
          targetUser: {
            totalPoints: 'desc',
          },
        },
        include: {
          targetUser: {
            select: {
              id: true,
              email: true,
              totalPoints: true,
              totalVote: true,
              profile: {
                select: {
                  id: true,
                  profileName: true,
                  imageUrl: true,
                },
                take: 1,
              },
            },
          },
        },
      }),

      this.prisma.racingVote.count({
        where,
      }),
    ]);

    const history = votes.map((vote) => ({
      id: vote.id,
      point: vote.point,
      createdAt: vote.createdAt,
      targetType: RacingVoteTargetType.USER,
      targetUser: vote.targetUser,
    }));

    return {
      data: history,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async deleteVote(voterId: string, voteId: string) {
    const vote = await this.prisma.racingVote.findUnique({
      where: { id: voteId },
      include: {
        post: {
          select: { id: true, userId: true, point: true, racingVote: true },
        },
        targetUser: {
          select: { id: true, totalPoints: true, totalVote: true },
        },
      },
    });

    if (!vote) {
      throw new NotFoundException('Racing vote not found');
    }

    if (vote.voterId !== voterId) {
      throw new ForbiddenException('You can only delete your own vote');
    }

    return this.prisma.$transaction(async (tx) => {
      if (vote.targetUserId) {
        await tx.user.update({
          where: { id: vote.targetUserId },
          data: {
            totalPoints: { decrement: vote.point },
            totalVote: { decrement: 1 },
          },
        });
      }

      if (vote.postId && vote.post) {
        await tx.post.update({
          where: { id: vote.postId },
          data: {
            point: { decrement: vote.point },
            racingVote: { decrement: 1 },
          },
        });

        await tx.user.update({
          where: { id: vote.post.userId },
          data: {
            totalPoints: { decrement: vote.point },
          },
        });
      }

      await tx.racingVote.delete({
        where: { id: voteId },
      });

      return {
        deleted: true,
        voteId,
        targetType: vote.targetUserId ? 'USER' : 'POST',
        revertedPoint: vote.point,
      };
    });
  }

  async myTodayVoteSummary(voterId: string) {
    const { startUtc, endUtc } = this.getDhakaDayRange();

    const votes = await this.prisma.racingVote.findMany({
      where: {
        voterId,
        createdAt: {
          gte: startUtc,
          lte: endUtc,
        },
      },
      include: {
        targetUser: { select: { id: true, email: true } },
        post: {
          select: {
            id: true,
            userId: true,
            point: true,
            caption: true,
            mediaUrl: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return {
      totalVotesToday: votes.length,
      remainingVotesToday: this.DAILY_LIMIT - votes.length,
      votes,
    };
  }

  async topVotedUsers(query: { limit?: string }) {
    const limit = Number(query?.limit || 10);

    const users = await this.prisma.user.findMany({
      where: { totalVote: { gt: 0 } },
      orderBy: [{ totalVote: 'desc' }, { totalPoints: 'desc' }],
      take: limit,
      select: {
        id: true,
        email: true,
        phone: true,
        totalPoints: true,
        totalVote: true,
        accountStatus: true,
        profile: {
          select: { id: true, profileName: true, imageUrl: true },
          take: 1,
        },
      },
    });

    const leaderboard = users.map((user, index) => ({
      rank: index + 1,
      user,
      totalVotes: user.totalVote,
      totalVotePoints: user.totalPoints,
    }));

    return {
      total: leaderboard.length,
      leaderboard,
    };
  }
}
