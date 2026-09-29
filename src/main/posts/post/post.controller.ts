import { GetUser } from '@/common/decorator/get-user.decorator';
import { JwtAuthGuard } from '@/common/guards/jwt-auth.guard';
import { handleRequest } from '@/common/helpers/handle.request';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Response } from 'express';
import { CreatePostDto } from './dto/create.post.dto';
import { FeedQueryDto } from './dto/feed-query.dto';
import { PostInsightSourceDto } from './dto/post-insight-source.dto';
import { RespondTagRequestDto } from './dto/respond-tag-request.dto';
import { TagRequestQueryDto } from './dto/tag-request-query.dto';
import { UpdatePostDto } from './dto/update-post.dto';
import { PostService } from './post.service';

@ApiTags('Posts')
@Controller('posts')
export class PostController {
  constructor(private readonly postsService: PostService) {}

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary:
      'Create post (earn +5). Optional: contentBooster=true costs -300 (requires totalPoints>=300).',
  })
  async createPost(
    @GetUser('userId') userId: string,
    @Body() dto: CreatePostDto,
  ) {
    return handleRequest(async () => {
      const post = await this.postsService.createPost(userId, dto);
      return post;
    }, 'Post created successfully');
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Get('feed')
  async getFeed(
    @GetUser('userId') userId: string,
    @Query() query: FeedQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const response = await handleRequest(
      () => this.postsService.getFeed(userId, query),
      'Feed fetched successfully',
    );

    res.status(response.statusCode);
    return response;
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Get('tag-requests/pending')
  @ApiOperation({
    summary: 'Get pending post tag requests for logged in user',
  })
  async getPendingTagRequests(
    @GetUser('userId') userId: string,
    @Query() query: TagRequestQueryDto,
  ) {
    return handleRequest(
      () => this.postsService.getPendingTagRequests(userId, query),
      'Pending tag requests fetched successfully',
    );
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Patch('tag-requests/:requestId/respond')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Accept or reject a post tag request' })
  async respondTagRequest(
    @Param('requestId') requestId: string,
    @GetUser('userId') userId: string,
    @Body() dto: RespondTagRequestDto,
  ) {
    return handleRequest(
      () => this.postsService.respondTagRequest(requestId, userId, dto),
      `Tag request ${dto.status.toLowerCase()} successfully`,
    );
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Get(':postId')
  async getSinglePost(
    @GetUser('userId') userId: string,
    @Param(
      'postId',
      new ParseUUIDPipe({
        exceptionFactory: () => new NotFoundException('Post not found'),
      }),
    )
    postId: string, // 👈 ParseUUIDPipe যুক্ত করা হয়েছে
    @Query() query: PostInsightSourceDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const response = await handleRequest(
      () => this.postsService.getSinglePost(userId, postId, query.source),
      'Post fetched successfully',
    );

    res.status(response.statusCode);
    return response;
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Get(':postId/insights')
  async getPostInsights(
    @GetUser('userId') userId: string,
    @Param('postId') postId: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const response = await handleRequest(
      () => this.postsService.getPostInsights(userId, postId),
      'Post insights fetched successfully',
    );

    res.status(response.statusCode);
    return response;
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Get(':postId/tag-requests')
  @ApiOperation({ summary: 'Get tag requests for a specific post' })
  async getPostTagRequests(
    @GetUser('userId') userId: string,
    @Param('postId') postId: string,
  ) {
    return handleRequest(
      () => this.postsService.getPostTagRequests(postId, userId),
      'Post tag requests fetched successfully',
    );
  }

  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Patch(':id')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Update post (only owner can update)' })
  async updatePost(
    @Param('id') id: string,
    @GetUser('userId') userId: string,
    @Body() dto: UpdatePostDto,
  ) {
    return handleRequest(async () => {
      const post = await this.postsService.updatePost(id, userId, dto);
      return post;
    }, 'Post updated successfully');
  }
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delete post (only owner can delete)' })
  @ApiResponse({ status: 200 })
  async deletePost(@Param('id') id: string, @GetUser('userId') userId: string) {
    return handleRequest(async () => {
      const result = await this.postsService.deletePost(id, userId);
      return result;
    }, 'Post deleted successfully');
  }

  @Delete('post/:id')
  async deletePostByAdmin(@Param('id') id: string) {
    return handleRequest(async () => {
      const result = await this.postsService.deletePostByAdmin(id);
      return result;
    }, 'Post deleted successfully');
  }
}
