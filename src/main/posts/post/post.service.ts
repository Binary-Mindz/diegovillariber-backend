import { PrismaService } from '@/common/prisma/prisma.service';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  MediaType,
  PostTagRequestStatus,
  PostViewSource,
  Prisma,
  ReportType,
  ViewerRelationType,
} from 'generated/prisma/client';
import { NotificationService } from '../../notification/notification.service';
import { SpottingRequestService } from '../../sportting-request/sportting-request.service';
import { CreatePostDto } from './dto/create.post.dto';
import { FeedQueryDto, FeedTab } from './dto/feed-query.dto';
import { RespondTagRequestDto } from './dto/respond-tag-request.dto';
import { TagRequestQueryDto } from './dto/tag-request-query.dto';
import { UpdatePostDto } from './dto/update-post.dto';
import { isSpotterPost, isVideoPost } from './utils/post-filter.utils';

const POST_REWARD_POINTS = 5;
const BOOST_COST_POINTS = 300;

function parseCsvEnum<T extends string>(value?: string): T[] | undefined {
  if (!value) return undefined;
  const arr = value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean) as T[];
  return arr.length ? arr : undefined;
}

@Injectable()
export class PostService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationService: NotificationService,
    private readonly spottingRequestService: SpottingRequestService,
  ) {}

  private readonly VIEW_DEDUP_MINUTES = 30;

  private getGroupedCount(
    count:
      | true
      | {
          source?: number;
          relationType?: number;
          _all?: number;
        }
      | undefined,
    key: 'source' | 'relationType' | '_all',
  ): number {
    if (!count || count === true) {
      return 0;
    }

    return count[key] ?? 0;
  }

  private async getExcludedUserIds(userId: string): Promise<string[]> {
    const blocks = await this.prisma.userBlock.findMany({
      where: {
        OR: [{ blockerId: userId }, { blockedUserId: userId }],
      },
      select: {
        blockerId: true,
        blockedUserId: true,
      },
    });

    const excludedUserIds = new Set<string>();

    for (const block of blocks) {
      if (block.blockerId !== userId) {
        excludedUserIds.add(block.blockerId);
      }
      if (block.blockedUserId !== userId) {
        excludedUserIds.add(block.blockedUserId);
      }
    }

    return [...excludedUserIds];
  }

  private async getHiddenPostIds(userId: string): Promise<string[]> {
    const hiddenPosts = await this.prisma.hidePost.findMany({
      where: { userId },
      select: { postId: true },
    });

    return hiddenPosts.map((item) => item.postId);
  }

  private async validatePostAccess(userId: string, postId: string) {
    const uuidRegex =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRegex.test(postId)) {
      throw new NotFoundException('Post not found');
    }

    const post = await this.prisma.post.findUnique({
      where: { id: postId },
      include: {
        user: { select: { id: true } },
        profile: {
          select: {
            id: true,
            imageUrl: true,
            profileName: true,
            activeType: true,
          },
        },
        hashtags: true,
        taggedUsers: { select: { id: true } },
        taggedProfiles: {
          include: {
            profile: {
              select: { id: true, profileName: true, imageUrl: true },
            },
          },
        },
      },
    });

    if (!post) {
      throw new NotFoundException('Post not found');
    }

    if (post.userId !== userId) {
      const hasCopyrightReport = await this.prisma.report.findFirst({
        where: {
          targetId: postId,
          targetType: ReportType.POST,
          reason: 'COPYRIGHT',
        },
        select: { id: true },
      });

      if (hasCopyrightReport) {
        throw new NotFoundException('Post not found');
      }
    }

    const blockedRelation = await this.prisma.userBlock.findFirst({
      where: {
        OR: [
          { blockerId: userId, blockedUserId: post.userId },
          { blockerId: post.userId, blockedUserId: userId },
        ],
      },
      select: { id: true },
    });

    if (blockedRelation) {
      throw new NotFoundException('Post not found');
    }

    return post;
  }

  private async getViewerRelationType(
    ownerId: string,
    viewerId: string,
  ): Promise<ViewerRelationType> {
    if (ownerId === viewerId) {
      return ViewerRelationType.SELF;
    }

    const follow = await this.prisma.follow.findFirst({
      where: {
        followerId: viewerId,
        followingId: ownerId,
      },
      select: { id: true },
    });

    return follow
      ? ViewerRelationType.FOLLOWER
      : ViewerRelationType.NON_FOLLOWER;
  }

  private async trackPostViewIfNeeded(
    viewerId: string,
    postId: string,
    ownerId: string,
    source?: PostViewSource,
  ) {
    const relationType = await this.getViewerRelationType(ownerId, viewerId);

    const recentThreshold = new Date(
      Date.now() - this.VIEW_DEDUP_MINUTES * 60 * 1000,
    );

    const existingRecentView = await this.prisma.postViewInsight.findFirst({
      where: {
        postId,
        viewerId,
        source: source ?? PostViewSource.DETAIL,
        viewedAt: { gte: recentThreshold },
      },
      select: { id: true },
    });

    if (existingRecentView) {
      return { counted: false };
    }

    await this.prisma.$transaction([
      this.prisma.postViewInsight.create({
        data: {
          postId,
          viewerId,
          source: source ?? PostViewSource.DETAIL,
          relationType,
        },
      }),
      this.prisma.post.update({
        where: { id: postId },
        data: { view: { increment: 1 } },
      }),
    ]);

    return { counted: true };
  }

  async createPost(userId: string, dto: CreatePostDto) {
    const wantBoost = dto.contentBooster === true;

    const hasLat = typeof dto.latitude === 'number';
    const hasLng = typeof dto.longitude === 'number';

    if ((hasLat && !hasLng) || (!hasLat && hasLng)) {
      throw new BadRequestException(
        'Both latitude and longitude must be provided together.',
      );
    }
    const hashtagIds = dto.hashtagIds
      ? Array.from(new Set(dto.hashtagIds))
      : [];

    const result = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { id: true, totalPoints: true, activeProfileId: true }, // <--- 'name: true' রিমুভ করা হয়েছে
      });
      if (!user) throw new NotFoundException('User not found');

      if (!user.activeProfileId) {
        throw new BadRequestException('No active profile selected');
      }
      const activeProfile = await tx.profile.findFirst({
        where: { id: user.activeProfileId, userId },
        select: { id: true, activeType: true },
      });
      if (!activeProfile) {
        throw new BadRequestException('Active profile not found for this user');
      }
      if (!activeProfile.activeType) {
        throw new BadRequestException('Active profile type not set');
      }
      const mediaType = dto.mediaType ?? MediaType.IMAGE;
      if (mediaType === MediaType.IMAGE) {
        if (dto.videoEditingDeclaration) {
          throw new BadRequestException(
            'videoEditingDeclaration is only allowed for VIDEO posts.',
          );
        }
      } else if (mediaType === MediaType.VIDEO) {
        if (dto.photoEditingDeclaration) {
          throw new BadRequestException(
            'photoEditingDeclaration is only allowed for IMAGE posts.',
          );
        }
      }

      const taggedUserIds = dto.taggedUserIds
        ? Array.from(new Set(dto.taggedUserIds)).filter((x) => x !== userId)
        : [];

      let taggedProfiles: { id: string }[] = [];

      if (taggedUserIds.length) {
        const found = await tx.user.findMany({
          where: { id: { in: taggedUserIds } },
          select: { id: true },
        });

        if (found.length !== taggedUserIds.length) {
          throw new BadRequestException('One or more tagged users are invalid');
        }

        const blockedRelations = await tx.userBlock.findMany({
          where: {
            OR: taggedUserIds.flatMap((targetUserId) => [
              { blockerId: userId, blockedUserId: targetUserId },
              { blockerId: targetUserId, blockedUserId: userId },
            ]),
          },
          select: { blockerId: true, blockedUserId: true },
        });

        if (blockedRelations.length > 0) {
          throw new BadRequestException(
            'You cannot tag users who are blocked or who blocked you',
          );
        }

        taggedProfiles = await tx.profile.findMany({
          where: {
            userId: { in: taggedUserIds },
            isActive: 'ACTIVE',
            suspend: false,
          },
          select: { id: true },
        });

        if (taggedProfiles.length !== taggedUserIds.length) {
          throw new BadRequestException(
            'One or more tagged users have inactive or suspended profiles',
          );
        }
      }

      if (wantBoost && user.totalPoints < BOOST_COST_POINTS) {
        throw new BadRequestException(
          `Not enough points to boost. Need at least ${BOOST_COST_POINTS} points.`,
        );
      }

      if (hashtagIds.length > 0) {
        const found = await tx.hashtag.findMany({
          where: { id: { in: hashtagIds }, isActive: true },
          select: { id: true },
        });

        if (found.length !== hashtagIds.length) {
          throw new BadRequestException(
            'One or more hashtags are invalid or inactive.',
          );
        }
      }

      const post = await tx.post.create({
        data: {
          userId,
          profileId: activeProfile.id,
          profileType: activeProfile.activeType,
          postType: dto.postType ?? undefined,
          assetType: dto.assetType ?? undefined,
          caption: dto.caption ?? null,
          mediaUrl: dto.mediaUrl ?? [],
          mediaType,
          postLocation: dto.postLocation ?? null,
          locationName: dto.locationName ?? null,
          locationAddress: dto.locationAddress ?? null,
          latitude: dto.latitude ?? null,
          longitude: dto.longitude ?? null,
          placeId: dto.placeId ?? null,
          locationVisibility: dto.locationVisibility ?? null,
          vehicleCategory: dto.vehicleCategory,
          visiualStyle: dto.visiualStyle ?? [],
          contextActivity: dto.contextActivity ?? [],
          subject: dto.subject ?? [],
          photoEditingDeclaration: dto.photoEditingDeclaration ?? null,
          videoEditingDeclaration: dto.videoEditingDeclaration ?? null,
          hashtags: hashtagIds.length
            ? { connect: hashtagIds.map((id) => ({ id })) }
            : undefined,
          point: POST_REWARD_POINTS,
          contentBooster: wantBoost,
        },
        include: {
          hashtags: true,
          taggedUsers: { select: { id: true } },
          profile: { select: { id: true, imageUrl: true, activeType: true } },
        },
      });

      if (taggedUserIds.length) {
        await tx.postTagRequest.createMany({
          data: taggedUserIds.map((targetUserId) => ({
            postId: post.id,
            taggedUserId: targetUserId,
            status: PostTagRequestStatus.PENDING,
          })),
          skipDuplicates: true,
        });
      }

      if (hashtagIds.length) {
        await tx.hashtag.updateMany({
          where: { id: { in: hashtagIds } },
          data: { usageCount: { increment: 1 } },
        });
      }

      await tx.userPoint.create({
        data: {
          userId,
          sourceType: 'POST',
          sourceId: post.id,
          earnBy: 'CREATE_POST',
          points: POST_REWARD_POINTS,
          note: 'Point earned for creating post',
        },
      });

      if (wantBoost) {
        await tx.userPoint.create({
          data: {
            userId,
            sourceType: 'POST',
            sourceId: post.id,
            earnBy: 'BOOST_POST',
            points: -BOOST_COST_POINTS,
            note: 'Point deducted for boosting post',
          },
        });
      }

      const delta = POST_REWARD_POINTS - (wantBoost ? BOOST_COST_POINTS : 0);

      const updatedUser = await tx.user.update({
        where: { id: userId },
        data: { totalPoints: { increment: delta } },
        select: { totalPoints: true },
      });

      return {
        post,
        earnedPoints: POST_REWARD_POINTS,
        boostCharged: wantBoost ? BOOST_COST_POINTS : 0,
        totalDelta: delta,
        userTotalPoints: updatedUser.totalPoints,
        taggedUserIds,
      };
    });

    // নোটিফিকেশন পাঠানোর কল (নিরাপদ ব্যাকগ্রাউন্ড প্রসেস)
    if (result.taggedUserIds && result.taggedUserIds.length > 0) {
      this.sendNotificationToTaggedUsers(
        userId,
        result.taggedUserIds,
        result.post.id,
      ).catch((err) => console.error('Failed to send tag notifications:', err));
    }

    this.spottingRequestService
      .processPostForSpottingMatches(result.post.id)
      .catch((error) => {
        console.error('Failed to process spotting matches for post', error);
      });

    return {
      post: result.post,
      earnedPoints: result.earnedPoints,
      boostCharged: result.boostCharged,
      totalDelta: result.totalDelta,
      userTotalPoints: result.userTotalPoints,
    };
  }

  private async sendNotificationToTaggedUsers(
    actorUserId: string,
    taggedUserIds: string[],
    postId: string,
  ) {
    const actorProfile = await this.prisma.profile.findFirst({
      where: { userId: actorUserId, isActive: 'ACTIVE' },
      select: { profileName: true },
    });
    const actorName = actorProfile?.profileName ?? 'Someone';

    const requests = await this.prisma.postTagRequest.findMany({
      where: { postId, taggedUserId: { in: taggedUserIds } },
      select: { id: true, taggedUserId: true },
    });

    const promises = requests.map((req) => {
      return this.notificationService.sendNotification({
        userId: req.taggedUserId,
        actorUserId: actorUserId,
        type: 'TAGGED' as any,
        channel: undefined,
        title: 'Post Tag Request',
        message: `${actorName} requested to tag you in a post.`,
        entityType: 'POST' as any,
        entityId: postId,
        meta: { tagRequestId: req.id, postId },
        deepLink: `/posts/${postId}`,
      });
    });

    await Promise.allSettled(promises);
  }

  async getFeed(userId: string, query: FeedQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 10;
    const skip = (page - 1) * limit;

    if (page < 1) throw new BadRequestException('page must be >= 1');
    if (limit < 1 || limit > 50) {
      throw new BadRequestException('limit must be between 1 and 50');
    }

    const excludedUserIds = await this.getExcludedUserIds(userId);
    const hiddenPostIds = await this.getHiddenPostIds(userId);

    const copyrightReports = await this.prisma.report.findMany({
      where: {
        targetType: 'POST',
        reason: 'COPYRIGHT',
      },
      select: { targetId: true },
    });

    const copyrightPostIds = copyrightReports.map((r) => r.targetId);
    const finalHiddenPostIds = [
      ...new Set([...hiddenPostIds, ...copyrightPostIds]),
    ];

    const visiualStyle = parseCsvEnum<any>(query.visiualStyle);
    const contextActivity = parseCsvEnum<any>(query.contextActivity);
    const subject = parseCsvEnum<any>(query.subject);

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { activeProfileId: true },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (!user.activeProfileId) {
      throw new BadRequestException('No active profile selected');
    }

    const activeProfile = await this.prisma.profile.findFirst({
      where: {
        id: user.activeProfileId,
        userId,
        isActive: 'ACTIVE',
        suspend: false,
      },
      select: { id: true, preference: true },
    });

    if (!activeProfile) {
      throw new BadRequestException('Active profile not found');
    }

    const followingUsers = await this.prisma.follow.findMany({
      where: { followerId: userId },
      select: { followingId: true },
    });
    const followingIds = followingUsers.map((item) => item.followingId);

    const followingProfiles = await this.prisma.profile.findMany({
      where: {
        userId: { in: followingIds },
        isActive: 'ACTIVE',
        suspend: false,
      },
      select: { id: true },
    });
    const followingProfileIds = followingProfiles.map((item) => item.id);

    let preferenceFilter: Prisma.PostWhereInput = {};

    if (activeProfile.preference === 'CAR') {
      preferenceFilter = { assetType: 'CAR' };
    } else if (activeProfile.preference === 'BIKE') {
      preferenceFilter = { assetType: 'BIKE' };
    }

    let tabWhereFilter: Prisma.PostWhereInput = {};

    if (query.tab === FeedTab.VIDEO) {
      tabWhereFilter = {
        OR: [
          { mediaType: MediaType.VIDEO },
          { videoEditingDeclaration: { not: null } },
        ],
      };
    } else if (query.tab === FeedTab.PHOTO) {
      tabWhereFilter = {
        mediaType: MediaType.IMAGE,
        videoEditingDeclaration: null,
      };
    } else if (query.tab === FeedTab.SPOTTER) {
      tabWhereFilter = {
        OR: [
          { profileType: 'SPOTTER' },
          { postType: 'Spotter_Post' },
          { profile: { activeType: 'SPOTTER' } },
        ],
      };
    }

    const where: Prisma.PostWhereInput = {
      userId: { notIn: excludedUserIds },
      id: { notIn: finalHiddenPostIds },
      AND: [
        preferenceFilter,
        tabWhereFilter,
        {
          OR: [
            {
              taggedProfiles: {
                some: {
                  profileId: { in: followingProfileIds },
                },
              },
            },
            {
              userId: { notIn: excludedUserIds },
            },
          ],
        },
      ],
      ...(query.postType ? { postType: query.postType } : {}),
      ...(query.boostedOnly === 'true' ? { contentBooster: true } : {}),
      ...(query.location
        ? { postLocation: { contains: query.location, mode: 'insensitive' } }
        : {}),
      ...(query.search
        ? {
            OR: [
              { caption: { contains: query.search, mode: 'insensitive' } },
              { postLocation: { contains: query.search, mode: 'insensitive' } },
            ],
          }
        : {}),
      ...(visiualStyle ? { visiualStyle: { hasSome: visiualStyle } } : {}),
      ...(contextActivity
        ? { contextActivity: { hasSome: contextActivity } }
        : {}),
      ...(subject ? { subject: { hasSome: subject } } : {}),
    };

    let orderBy: Prisma.PostOrderByWithRelationInput[] = [
      { createdAt: 'desc' },
    ];

    if (query.tab === FeedTab.TRENDING) {
      orderBy = [{ racingVote: 'desc' }, { createdAt: 'desc' }];
    } else if (query.tab === FeedTab.TOP) {
      orderBy = [{ ratingAverage: 'desc' }, { createdAt: 'desc' }];
    } else if (query.sort === 'topLiked') {
      orderBy = [{ like: 'desc' }, { createdAt: 'desc' }];
    } else if (query.sort === 'boosted') {
      orderBy = [{ contentBooster: 'desc' }, { createdAt: 'desc' }];
    }

    const [data, total] = await this.prisma.$transaction([
      this.prisma.post.findMany({
        where,
        orderBy,
        skip,
        take: limit,
        include: {
          user: { select: { id: true } },
          profile: {
            select: {
              id: true,
              profileName: true,
              imageUrl: true,
              activeType: true,
              preference: true,
            },
          },
          hashtags: true,
          taggedUsers: { select: { id: true } },
          taggedProfiles: {
            include: {
              profile: {
                select: { id: true, profileName: true, imageUrl: true },
              },
            },
          },
        },
      }),
      this.prisma.post.count({ where }),
    ]);

    const totalPages = Math.ceil(total / limit);

    return {
      data,
      meta: {
        page,
        limit,
        total,
        totalPages,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1,
      },
    };
  }

  async getSinglePost(userId: string, postId: string, source?: PostViewSource) {
    const post = await this.validatePostAccess(userId, postId);

    await this.trackPostViewIfNeeded(userId, postId, post.userId, source);

    return post;
  }

  async getPostInsights(userId: string, postId: string) {
    const post = await this.prisma.post.findUnique({
      where: { id: postId },
      select: {
        id: true,
        userId: true,
        view: true,
        like: true,
        comment: true,
        share: true,
        repost: true,
        createdAt: true,
      },
    });

    if (!post) {
      throw new NotFoundException('Post not found');
    }

    if (post.userId !== userId) {
      throw new ForbiddenException(
        'You are not allowed to view this post insight',
      );
    }

    const hasCopyrightReport = await this.prisma.report.findFirst({
      where: {
        targetId: postId,
        targetType: ReportType.POST,
        reason: 'COPYRIGHT',
      },
      select: { id: true },
    });

    if (hasCopyrightReport) {
      throw new ForbiddenException(
        'Insights are disabled for this post due to a pending copyright issue.',
      );
    }

    const [sourceStats, relationStats] = await this.prisma.$transaction([
      this.prisma.postViewInsight.groupBy({
        by: ['source'],
        where: { postId },
        _count: { source: true },
        orderBy: { source: 'asc' },
      }),
      this.prisma.postViewInsight.groupBy({
        by: ['relationType'],
        where: { postId },
        _count: { relationType: true },
        orderBy: { relationType: 'asc' },
      }),
    ]);

    const totalViews = post.view;
    const totalInteractions =
      post.like + post.comment + post.share + post.repost;

    const followerViews = this.getGroupedCount(
      relationStats.find((x) => x.relationType === ViewerRelationType.FOLLOWER)
        ?._count,
      'relationType',
    );

    const nonFollowerViews = this.getGroupedCount(
      relationStats.find(
        (x) => x.relationType === ViewerRelationType.NON_FOLLOWER,
      )?._count,
      'relationType',
    );

    const selfViews = this.getGroupedCount(
      relationStats.find((x) => x.relationType === ViewerRelationType.SELF)
        ?._count,
      'relationType',
    );

    const topSourcesOfViews = sourceStats.map((item) => {
      const count = this.getGroupedCount(item._count, 'source');

      return {
        source: item.source,
        count,
        percentage:
          totalViews > 0 ? Number(((count / totalViews) * 100).toFixed(2)) : 0,
      };
    });

    const audience = {
      followers: followerViews,
      nonFollowers: nonFollowerViews,
      self: selfViews,
    };

    const followerVsNonFollower = {
      followersPercentage:
        totalViews > 0
          ? Number(((followerViews / totalViews) * 100).toFixed(2))
          : 0,
      nonFollowersPercentage:
        totalViews > 0
          ? Number(((nonFollowerViews / totalViews) * 100).toFixed(2))
          : 0,
      selfPercentage:
        totalViews > 0
          ? Number(((selfViews / totalViews) * 100).toFixed(2))
          : 0,
    };

    return {
      overview: {
        views: totalViews,
        interactions: totalInteractions,
        profileActivity: totalInteractions,
      },
      engagement: {
        likes: post.like,
        comments: post.comment,
        shares: post.share,
        reposts: post.repost,
      },
      audience,
      followerVsNonFollower,
      topSourcesOfViews,
    };
  }

  async updatePost(postId: string, userId: string, dto: UpdatePostDto) {
    if (dto.contentBooster !== undefined) {
      throw new BadRequestException('contentBooster cannot be updated');
    }

    const hasLat = typeof dto.latitude === 'number';
    const hasLng = typeof dto.longitude === 'number';

    if ((hasLat && !hasLng) || (!hasLat && hasLng)) {
      throw new BadRequestException(
        'Both latitude and longitude must be provided together.',
      );
    }

    return this.prisma
      .$transaction(async (tx) => {
        const existing = await tx.post.findUnique({
          where: { id: postId },
          include: {
            hashtags: { select: { id: true } },
            taggedUsers: { select: { id: true } },
          },
        });

        if (!existing) {
          throw new NotFoundException('Post not found');
        }

        if (existing.userId !== userId) {
          throw new ForbiddenException(
            'You are not allowed to update this post',
          );
        }

        const nextHashtagIds =
          dto.hashtagIds !== undefined
            ? Array.from(new Set(dto.hashtagIds))
            : undefined;

        const nextTaggedUserIds =
          dto.taggedUserIds !== undefined
            ? Array.from(new Set(dto.taggedUserIds)).filter(
                (id) => id !== userId,
              )
            : undefined;

        const finalMediaType = dto.mediaType ?? existing.mediaType;

        const finalPhotoEditingDeclaration =
          dto.photoEditingDeclaration === undefined
            ? existing.photoEditingDeclaration
            : dto.photoEditingDeclaration;

        const finalVideoEditingDeclaration =
          dto.videoEditingDeclaration === undefined
            ? existing.videoEditingDeclaration
            : dto.videoEditingDeclaration;

        if (
          finalMediaType === MediaType.IMAGE &&
          finalVideoEditingDeclaration
        ) {
          throw new BadRequestException(
            'videoEditingDeclaration is only allowed for VIDEO posts.',
          );
        }

        if (
          finalMediaType === MediaType.VIDEO &&
          finalPhotoEditingDeclaration
        ) {
          throw new BadRequestException(
            'photoEditingDeclaration is only allowed for IMAGE posts.',
          );
        }

        if (nextHashtagIds !== undefined && nextHashtagIds.length > 0) {
          const foundHashtags = await tx.hashtag.findMany({
            where: { id: { in: nextHashtagIds }, isActive: true },
            select: { id: true },
          });

          if (foundHashtags.length !== nextHashtagIds.length) {
            throw new BadRequestException(
              'One or more hashtags are invalid or inactive.',
            );
          }
        }

        let taggedProfiles: { id: string }[] = [];

        if (nextTaggedUserIds !== undefined && nextTaggedUserIds.length > 0) {
          const foundUsers = await tx.user.findMany({
            where: { id: { in: nextTaggedUserIds } },
            select: { id: true },
          });

          if (foundUsers.length !== nextTaggedUserIds.length) {
            throw new BadRequestException(
              'One or more tagged users are invalid',
            );
          }

          const blockedRelations = await tx.userBlock.findMany({
            where: {
              OR: nextTaggedUserIds.flatMap((targetUserId) => [
                { blockerId: userId, blockedUserId: targetUserId },
                { blockerId: targetUserId, blockedUserId: userId },
              ]),
            },
            select: { blockerId: true, blockedUserId: true },
          });

          if (blockedRelations.length > 0) {
            throw new BadRequestException(
              'You cannot tag users who are blocked or who blocked you',
            );
          }

          taggedProfiles = await tx.profile.findMany({
            where: {
              userId: { in: nextTaggedUserIds },
              isActive: 'ACTIVE',
              suspend: false,
            },
            select: { id: true },
          });

          // 🎯 ফিক্স: আপডেট করার সময়ও ইনঅ্যাক্টিভ প্রোফাইল ভ্যালিডেশন নিশ্চিত করা হলো
          if (taggedProfiles.length !== nextTaggedUserIds.length) {
            throw new BadRequestException(
              'One or more tagged users have inactive or suspended profiles',
            );
          }
        }

        const oldHashtagIds = existing.hashtags.map((item) => item.id);

        const updateData: Prisma.PostUpdateInput = {
          ...(dto.postType !== undefined ? { postType: dto.postType } : {}),
          ...(dto.assetType !== undefined ? { assetType: dto.assetType } : {}),
          ...(dto.caption !== undefined
            ? { caption: dto.caption ?? null }
            : {}),
          ...(dto.mediaUrl !== undefined
            ? { mediaUrl: dto.mediaUrl ?? [] }
            : {}),
          ...(dto.mediaType !== undefined ? { mediaType: dto.mediaType } : {}),
          ...(dto.vehicleCategory !== undefined
            ? { vehicleCategory: dto.vehicleCategory ?? null }
            : {}),
          ...(dto.photoEditingDeclaration !== undefined
            ? { photoEditingDeclaration: dto.photoEditingDeclaration ?? null }
            : {}),
          ...(dto.videoEditingDeclaration !== undefined
            ? { videoEditingDeclaration: dto.videoEditingDeclaration ?? null }
            : {}),
          ...(dto.postLocation !== undefined
            ? { postLocation: dto.postLocation ?? null }
            : {}),
          ...(dto.locationVisibility !== undefined
            ? { locationVisibility: dto.locationVisibility ?? null }
            : {}),
          ...(dto.locationName !== undefined
            ? { locationName: dto.locationName ?? null }
            : {}),
          ...(dto.locationAddress !== undefined
            ? { locationAddress: dto.locationAddress ?? null }
            : {}),
          ...(dto.latitude !== undefined
            ? { latitude: dto.latitude ?? null }
            : {}),
          ...(dto.longitude !== undefined
            ? { longitude: dto.longitude ?? null }
            : {}),
          ...(dto.placeId !== undefined
            ? { placeId: dto.placeId ?? null }
            : {}),
          ...(dto.visiualStyle !== undefined
            ? { visiualStyle: dto.visiualStyle ?? [] }
            : {}),
          ...(dto.contextActivity !== undefined
            ? { contextActivity: dto.contextActivity ?? [] }
            : {}),
          ...(dto.subject !== undefined ? { subject: dto.subject ?? [] } : {}),
          ...(nextHashtagIds !== undefined
            ? { hashtags: { set: nextHashtagIds.map((id) => ({ id })) } }
            : {}),
        };

        if (
          Object.keys(updateData).length === 0 &&
          nextHashtagIds === undefined &&
          nextTaggedUserIds === undefined
        ) {
          throw new BadRequestException('No valid fields provided to update');
        }

        const newlyRequestedUserIds: string[] = [];

        if (nextTaggedUserIds !== undefined) {
          const existingTagRequests = await tx.postTagRequest.findMany({
            where: { postId },
            select: { id: true, taggedUserId: true, status: true },
          });

          const existingRequestedUserIds = existingTagRequests.map(
            (r) => r.taggedUserId,
          );

          const removedUserIds = existingRequestedUserIds.filter(
            (id) => !nextTaggedUserIds.includes(id),
          );

          if (removedUserIds.length > 0) {
            await tx.postTagRequest.deleteMany({
              where: {
                postId,
                taggedUserId: { in: removedUserIds },
              },
            });

            await tx.post.update({
              where: { id: postId },
              data: {
                taggedUsers: {
                  disconnect: removedUserIds.map((id) => ({ id })),
                },
              },
            });

            const removedProfiles = await tx.profile.findMany({
              where: { userId: { in: removedUserIds } },
              select: { id: true },
            });

            if (removedProfiles.length > 0) {
              await tx.taggedProfilePost.deleteMany({
                where: {
                  postId,
                  profileId: { in: removedProfiles.map((p) => p.id) },
                },
              });
            }
          }

          for (const targetUserId of nextTaggedUserIds) {
            const existingReq = existingTagRequests.find(
              (r) => r.taggedUserId === targetUserId,
            );

            if (
              !existingReq ||
              existingReq.status === PostTagRequestStatus.REJECTED
            ) {
              await tx.postTagRequest.upsert({
                where: {
                  postId_taggedUserId: {
                    postId,
                    taggedUserId: targetUserId,
                  },
                },
                update: {
                  status: PostTagRequestStatus.PENDING,
                },
                create: {
                  postId,
                  taggedUserId: targetUserId,
                  status: PostTagRequestStatus.PENDING,
                },
              });
              newlyRequestedUserIds.push(targetUserId);
            }
          }
        }

        if (nextHashtagIds !== undefined) {
          const removedHashtagIds = oldHashtagIds.filter(
            (id) => !nextHashtagIds.includes(id),
          );
          const addedHashtagIds = nextHashtagIds.filter(
            (id) => !oldHashtagIds.includes(id),
          );

          if (removedHashtagIds.length > 0) {
            for (const hashtagId of removedHashtagIds) {
              await tx.hashtag.update({
                where: { id: hashtagId },
                data: { usageCount: { decrement: 1 } },
              });
            }
          }

          if (addedHashtagIds.length > 0) {
            await tx.hashtag.updateMany({
              where: { id: { in: addedHashtagIds } },
              data: { usageCount: { increment: 1 } },
            });
          }
        }

        const updated = await tx.post.update({
          where: { id: postId },
          data: updateData,
          include: {
            hashtags: true,
            taggedUsers: { select: { id: true } },
            profile: { select: { id: true, imageUrl: true, activeType: true } },
            taggedProfiles: {
              include: {
                profile: {
                  select: { id: true, profileName: true, imageUrl: true },
                },
              },
            },
          },
        });

        return { updated, newlyRequestedUserIds };
      })
      .then((res) => {
        if (res.newlyRequestedUserIds.length > 0) {
          this.sendNotificationToTaggedUsers(
            userId,
            res.newlyRequestedUserIds,
            postId,
          ).catch((err) =>
            console.error('Failed to send tag notifications on update:', err),
          );
        }
        return res.updated;
      });
  }

  // 🎯 ট্যাগড পোস্ট এবং নিজের পোস্ট একই সাথে এই মেথডে নিখুঁতভাবে হ্যান্ডেল হচ্ছে!
  async getProfilePosts(profileId: string) {
    return await this.prisma.post.findMany({
      where: {
        OR: [
          { profileId },
          {
            taggedProfiles: {
              some: { profileId },
            },
          },
        ],
      },
      orderBy: { createdAt: 'desc' },
      include: {
        user: { select: { id: true } },
        profile: {
          select: {
            id: true,
            profileName: true,
            imageUrl: true,
            activeType: true,
          },
        },
        hashtags: true,
        taggedUsers: { select: { id: true } },
        taggedProfiles: {
          include: {
            profile: {
              select: { id: true, profileName: true, imageUrl: true },
            },
          },
        },
      },
    });
  }

  async deletePost(postId: string, userId: string) {
    return this.prisma.$transaction(async (tx) => {
      const post = await tx.post.findUnique({
        where: { id: postId },
        select: { id: true, userId: true },
      });

      if (!post) throw new NotFoundException('Post not found');

      if (post.userId !== userId) {
        throw new ForbiddenException('You are not allowed to delete this post');
      }

      await tx.post.delete({ where: { id: postId } });

      return { deleted: true, postId };
    });
  }

  async respondTagRequest(
    requestId: string,
    userId: string,
    dto: RespondTagRequestDto,
  ) {
    const tagRequest = await this.prisma.postTagRequest.findUnique({
      where: { id: requestId },
      include: {
        post: {
          select: {
            id: true,
            userId: true,
          },
        },
      },
    });

    if (!tagRequest) {
      throw new NotFoundException('Tag request not found');
    }

    if (tagRequest.taggedUserId !== userId) {
      throw new ForbiddenException(
        'You are not authorized to respond to this tag request',
      );
    }

    if (tagRequest.status === dto.status) {
      return tagRequest;
    }

    return this.prisma.$transaction(async (tx) => {
      const updatedRequest = await tx.postTagRequest.update({
        where: { id: requestId },
        data: { status: dto.status },
      });

      if (dto.status === PostTagRequestStatus.ACCEPTED) {
        await tx.post.update({
          where: { id: tagRequest.postId },
          data: {
            taggedUsers: { connect: { id: userId } },
          },
        });

        const activeProfile = await tx.profile.findFirst({
          where: { userId, isActive: 'ACTIVE', suspend: false },
          select: { id: true, profileName: true },
        });

        if (activeProfile) {
          await tx.taggedProfilePost.upsert({
            where: {
              postId_profileId: {
                postId: tagRequest.postId,
                profileId: activeProfile.id,
              },
            },
            update: {},
            create: {
              postId: tagRequest.postId,
              profileId: activeProfile.id,
            },
          });
        }

        const userProfile =
          activeProfile ??
          (await tx.profile.findFirst({
            where: { userId },
            select: { profileName: true },
          }));
        const responderName = userProfile?.profileName ?? 'A user';

        this.notificationService
          .sendNotification({
            userId: tagRequest.post.userId,
            actorUserId: userId,
            type: 'TAGGED' as any,
            title: 'Tag Request Accepted',
            message: `${responderName} accepted your tag request.`,
            entityType: 'POST' as any,
            entityId: tagRequest.postId,
            deepLink: `/posts/${tagRequest.postId}`,
          })
          .catch((err) =>
            console.error('Failed to send tag accept notification:', err),
          );
      } else if (dto.status === PostTagRequestStatus.REJECTED) {
        await tx.post.update({
          where: { id: tagRequest.postId },
          data: {
            taggedUsers: { disconnect: { id: userId } },
          },
        });

        const userProfiles = await tx.profile.findMany({
          where: { userId },
          select: { id: true },
        });

        if (userProfiles.length) {
          await tx.taggedProfilePost.deleteMany({
            where: {
              postId: tagRequest.postId,
              profileId: { in: userProfiles.map((p) => p.id) },
            },
          });
        }
      }

      return updatedRequest;
    });
  }

  async getPendingTagRequests(userId: string, query: TagRequestQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const skip = (page - 1) * limit;

    const statusFilter = query.status ?? PostTagRequestStatus.PENDING;

    const where: Prisma.PostTagRequestWhereInput = {
      taggedUserId: userId,
      status: statusFilter,
    };

    const [data, total] = await Promise.all([
      this.prisma.postTagRequest.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: {
          post: {
            include: {
              profile: {
                select: {
                  id: true,
                  profileName: true,
                  imageUrl: true,
                  activeType: true,
                },
              },
            },
          },
        },
      }),
      this.prisma.postTagRequest.count({ where }),
    ]);

    return {
      data,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async getPostTagRequests(postId: string, userId: string) {
    const post = await this.prisma.post.findUnique({
      where: { id: postId },
      select: { id: true, userId: true },
    });

    if (!post) {
      throw new NotFoundException('Post not found');
    }

    const tagRequests = await this.prisma.postTagRequest.findMany({
      where: { postId },
      include: {
        taggedUser: {
          select: {
            id: true,
            email: true,
            profile: {
              select: {
                id: true,
                profileName: true,
                imageUrl: true,
                isActive: true,
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return tagRequests;
  }

  async deletePostByAdmin(postId: string) {
    const post = await this.prisma.post.delete({ where: { id: postId } });

    return post.id;
  }

  _isVideoPost(post: {
    mediaType?: string | null;
    postType?: string | null;
    videoEditingDeclaration?: any;
    mediaUrl?: string[] | null;
  }): boolean {
    return isVideoPost(post);
  }

  _isSpotterPost(post: {
    profileType?: string | null;
    postType?: string | null;
    profile?: { activeType?: string | null } | null;
  }): boolean {
    return isSpotterPost(post);
  }
}
