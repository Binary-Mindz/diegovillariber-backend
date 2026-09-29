import { PrismaService } from '@/common/prisma/prisma.service';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import {
  AccountType,
  BusinessCategory,
  ContentCategory,
  IsActive,
  RacingType,
  Type as ProfileType,
  Type,
  VehicleCategory, // Prisma enum name: Type
} from 'generated/prisma/enums';
import { CreateProfileDto } from './dto/create.profile.dto';
import { Prisma } from 'generated/prisma/client';
import { assertPayloadMatchesType } from './utils/profile-type.validator';

type UpdateProfileBaseDto = Partial<
  Pick<
    CreateProfileDto,
    | 'profileName'
    | 'bio'
    | 'imageUrl'
    | 'instagramHandler'
    | 'accountType'
    | 'preference'
    | 'locationStatus'
  >
>;

type ChangeProfileTypeDto = Pick<CreateProfileDto, 'profileType'> &
  Partial<
    Pick<
      CreateProfileDto,
      'spotter' | 'owner' | 'creator' | 'business' | 'proDriver' | 'simRacing'
    >
  >;

type ProfileCreateWithRelations = Prisma.ProfileCreateInput & {
  spotter?: Prisma.SpotterProfileCreateNestedOneWithoutProfileInput;
  owner?: Prisma.OwnerProfileCreateNestedOneWithoutProfileInput;
  creator?: Prisma.ContentCreatorProfileCreateNestedOneWithoutProfileInput;
  business?: Prisma.BusinessProfileCreateNestedOneWithoutProfileInput;
  proDriver?: Prisma.ProDriverProfileCreateNestedOneWithoutProfileInput;
  simRacing?: Prisma.SimRacingProfileCreateNestedOneWithoutProfileInput;
};

@Injectable()
export class ProfileService {
  constructor(private prisma: PrismaService) {}
  async createProfile(currentUserId: string, dto: CreateProfileDto) {
    assertPayloadMatchesType(dto);

    const user = await this.prisma.user.findUnique({
      where: { id: currentUserId },
      select: { id: true },
    });
    if (!user) throw new NotFoundException('User not found');

    if (dto.profileName) {
      const existingWithName = await this.prisma.profile.findFirst({
        where: {
          profileName: dto.profileName,
          userId: { not: currentUserId },
        },
        select: { id: true },
      });
      if (existingWithName) {
        throw new ConflictException('Profile name is already taken');
      }
    }

    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.profile.findUnique({
        where: { userId: currentUserId },
        select: { id: true, userId: true },
      });

      const baseData = {
        profileName: dto.profileName ?? null,
        bio: dto.bio ?? null,
        imageUrl: dto.imageUrl ?? null,
        instagramHandler: dto.instagramHandler ?? null,
        accountType: dto.accountType ?? AccountType.PUBLIC,
        isActive: IsActive.ACTIVE,
        suspend: false,
        activeType: dto.profileType,
        preference: dto.preference,
      };

      if (existing) {
        await tx.profile.update({
          where: { id: existing.id },
          data: baseData,
        });

        await this.ensureSubProfileForType(tx, existing.id, dto);

        if (this.shouldCreateDefaultGarage(dto.profileType)) {
          await this.ensureDefaultGarage(tx, existing.id);
        }

        return tx.profile.findUnique({
          where: { id: existing.id },
          include: this.profileInclude(),
        });
      }

      const created = await tx.profile.create({
        data: {
          user: { connect: { id: user.id } },
          ...baseData,
          ...(await this.buildCreateNestedForType(dto)),
        } as any,
        include: this.profileInclude(),
      });

      if (this.shouldCreateDefaultGarage(dto.profileType)) {
        await this.ensureDefaultGarage(tx, created.id);
      }

      return tx.profile.findUnique({
        where: { id: created.id },
        include: this.profileInclude(),
      });
    });
  }

  async getProfilesByUserId(userId: string) {
    const profiles = await this.prisma.profile.findMany({
      where: { userId },
      include: this.profileInclude(),
    });

    if (!profiles.length) throw new NotFoundException('Profile not found');
    return profiles;
  }

  async getProfileById(profileId: string) {
    const profile = await this.prisma.profile.findUnique({
      where: { id: profileId },
      include: this.profileInclude(),
    });

    if (!profile) throw new NotFoundException('Profile not found');
    return profile;
  }

  async updateProfileBase(
    profileId: string,
    currentUserId: string,
    dto: UpdateProfileBaseDto,
  ) {
    const profile = await this.prisma.profile.findUnique({
      where: { id: profileId },
      select: { id: true, userId: true },
    });
    if (!profile) throw new NotFoundException('Profile not found');
    if (profile.userId !== currentUserId)
      throw new ForbiddenException('No access');

    if (dto.profileName !== undefined && dto.profileName !== null) {
      const existingWithName = await this.prisma.profile.findFirst({
        where: {
          profileName: dto.profileName,
          NOT: { id: profileId },
        },
        select: { id: true },
      });
      if (existingWithName) {
        throw new ConflictException(
          'Profile name is already in use by another user',
        );
      }
    }

    return this.prisma.profile.update({
      where: { id: profileId },
      data: {
        profileName: dto.profileName ?? undefined,
        bio: dto.bio ?? undefined,
        imageUrl: dto.imageUrl ?? undefined,
        instagramHandler: dto.instagramHandler ?? undefined,
        accountType: dto.accountType as any,
        preference: dto.preference as any,
        locationStatus: dto?.locationStatus ?? undefined,
      },
      include: this.profileInclude(),
    });
  }

  async changeProfileType(
    profileId: string,
    currentUserId: string,
    dto: ChangeProfileTypeDto,
  ) {
    assertPayloadMatchesType(dto);

    return this.prisma.$transaction(async (tx) => {
      const profile = await tx.profile.findUnique({
        where: { id: profileId },
        include: { simRacing: true },
      });
      if (!profile) throw new NotFoundException('Profile not found');
      if (profile.userId !== currentUserId)
        throw new ForbiddenException('No access');

      switch (dto.profileType) {
        case ProfileType.SPOTTER:
          await tx.spotterProfile.upsert({
            where: { profileId },
            update: {},
            create: { profileId },
          });
          break;

        case ProfileType.OWNER:
          await tx.ownerProfile.upsert({
            where: { profileId },
            update: {},
            create: { profileId },
          });
          break;

        case ProfileType.CONTENT_CREATOR:
          await tx.contentCreatorProfile.upsert({
            where: { profileId },
            update: {
              creatorCategory:
                (dto.creator?.creatorCategory as any) ?? undefined,
              youtubeChanel: dto.creator?.youtubeChanel ?? undefined,
              portfolioWebsite: dto.creator?.portfolioWebsite ?? undefined,
            },
            create: {
              profileId,
              creatorCategory:
                (dto.creator?.creatorCategory as any) ??
                ContentCategory.PHOTOGRAPHY,
              youtubeChanel: dto.creator?.youtubeChanel ?? null,
              portfolioWebsite: dto.creator?.portfolioWebsite ?? null,
            },
          });
          break;

        case ProfileType.PRO_BUSSINESS: {
          if (!dto.business?.businessName || !dto.business?.location) {
            throw new BadRequestException(
              'businessName and location are required for BUSINESS profile',
            );
          }
          await tx.businessProfile.upsert({
            where: { profileId },
            update: {
              businessCategory:
                (dto.business.businessCategory as any) ?? undefined,
              businessName: dto.business.businessName,
              location: dto.business.location,
            },
            create: {
              profileId,
              businessCategory:
                (dto.business.businessCategory as any) ??
                BusinessCategory.Detailling_Care,
              businessName: dto.business.businessName,
              location: dto.business.location,
            },
          });
          break;
        }

        case ProfileType.PRO_DRIVER: {
          if (!dto.proDriver?.location) {
            throw new BadRequestException(
              'location is required for PRO_DRIVER profile',
            );
          }
          await tx.proDriverProfile.upsert({
            where: { profileId },
            update: {
              racingDiscipline:
                (dto.proDriver.racingDiscipline as any) ?? undefined,
              location: dto.proDriver.location,
            },
            create: {
              profileId,
              racingDiscipline:
                (dto.proDriver.racingDiscipline as any) ??
                VehicleCategory.MOTOCROSS,
              location: dto.proDriver.location,
            },
          });
          break;
        }

        case ProfileType.SIM_RACING_DRIVER: {
          const sim = await tx.simRacingProfile.upsert({
            where: { profileId },
            update: {},
            create: { profileId },
          });

          const payload = dto.simRacing;
          if (payload?.hardwareSetup) {
            await tx.hardwareSetup.upsert({
              where: { simRacingId: sim.id },
              update: { ...payload.hardwareSetup },
              create: { simRacingId: sim.id, ...payload.hardwareSetup },
            });
          }
          if (payload?.displayAndPcSetup) {
            await tx.displayAndPcSetup.upsert({
              where: { simRacingId: sim.id },
              update: { ...payload.displayAndPcSetup },
              create: { simRacingId: sim.id, ...payload.displayAndPcSetup },
            });
          }
          if (payload?.drivingAssistant) {
            await tx.drivingAssistant.upsert({
              where: { simRacingId: sim.id },
              update: { ...payload.drivingAssistant },
              create: { simRacingId: sim.id, ...payload.drivingAssistant },
            });
          }
          if (payload?.racing) {
            await tx.racing.upsert({
              where: { simRacingId: sim.id },
              update: { ...payload.racing },
              create: { simRacingId: sim.id, ...payload.racing },
            });
          }
          if (payload?.setupDescription) {
            await tx.setupDescriptionPhoto.upsert({
              where: { simRacingId: sim.id },
              update: { ...payload.setupDescription },
              create: { simRacingId: sim.id, ...payload.setupDescription },
            });
          }
          break;
        }

        default:
          throw new BadRequestException('Invalid profile type');
      }

      //  ensure default garage for OWNER/PRO_DRIVER/CONTENT_CREATOR
      if (this.shouldCreateDefaultGarage(dto.profileType)) {
        await this.ensureDefaultGarage(tx, profileId);
      }

      //  profile.activeType update (তোমার code এ এখন নেই)
      await tx.profile.update({
        where: { id: profileId },
        data: { activeType: dto.profileType },
      });

      return tx.profile.findUnique({
        where: { id: profileId },
        include: this.profileInclude(),
      });
    });
  }

  private profileInclude(): Prisma.ProfileInclude {
    return {
      user: {
        select: { id: true, email: true, phone: true },
      },
      spotter: true,
      owner: true,
      creator: true,
      business: true,
      proDriver: true,
      simRacing: {
        include: {
          hardwareSetup: true,
          displayAndPcSetup: true,
          drivingAssistant: true,
          racing: true,
          setupDescription: true,
        },
      },

      garages: {
        include: {
          cars: true,
        },
      },
    };
  }

  private async buildCreateNestedForType(dto: CreateProfileDto) {
    switch (dto.profileType) {
      case ProfileType.SPOTTER:
        return { spotter: { create: dto.spotter ?? {} } };

      case ProfileType.OWNER:
        return { owner: { create: dto.owner ?? {} } };

      case ProfileType.CONTENT_CREATOR:
        return {
          creator: {
            create: {
              creatorCategory:
                dto.creator?.creatorCategory ?? ContentCategory.PHOTOGRAPHY,
              youtubeChanel: dto.creator?.youtubeChanel ?? null,
              portfolioWebsite: dto.creator?.portfolioWebsite ?? null,
            },
          },
        };

      case ProfileType.PRO_BUSSINESS: {
        if (!dto.business?.businessName || !dto.business?.location) {
          throw new BadRequestException(
            'businessName and location are required for BUSINESS profile',
          );
        }
        return {
          business: {
            create: {
              businessCategory:
                dto.business.businessCategory ??
                BusinessCategory.Detailling_Care,
              businessName: dto.business.businessName,
              location: dto.business.location,
            },
          },
        };
      }

      case ProfileType.PRO_DRIVER: {
        if (!dto.proDriver?.location) {
          throw new BadRequestException(
            'location is required for PRO_DRIVER profile',
          );
        }
        return {
          proDriver: {
            create: {
              racingDiscipline:
                (dto.proDriver.racingDiscipline as any) ?? RacingType.GT_Racing,
              location: dto.proDriver.location,
            },
          },
        };
      }

      case ProfileType.SIM_RACING_DRIVER: {
        const sim = dto.simRacing ?? {};
        return {
          simRacing: {
            create: {
              hardwareSetup: sim.hardwareSetup
                ? { create: { ...sim.hardwareSetup } }
                : undefined,
              displayAndPcSetup: sim.displayAndPcSetup
                ? { create: { ...sim.displayAndPcSetup } }
                : undefined,
              drivingAssistant: sim.drivingAssistant
                ? { create: { ...sim.drivingAssistant } }
                : undefined,
              racing: sim.racing ? { create: { ...sim.racing } } : undefined,
              setupDescription: sim.setupDescription
                ? { create: { ...sim.setupDescription } }
                : undefined,
            },
          },
        };
      }

      default:
        throw new BadRequestException('Invalid profile type');
    }
  }

  private async ensureSubProfileForType(
    tx: any,
    profileId: string,
    dto: CreateProfileDto,
  ) {
    switch (dto.profileType) {
      case ProfileType.SPOTTER:
        await tx.spotterProfile.upsert({
          where: { profileId },
          update: { ...(dto.spotter ?? {}) },
          create: { profileId, ...(dto.spotter ?? {}) },
        });
        break;

      case ProfileType.OWNER:
        await tx.ownerProfile.upsert({
          where: { profileId },
          update: { ...(dto.owner ?? {}) },
          create: { profileId, ...(dto.owner ?? {}) },
        });
        break;

      case ProfileType.CONTENT_CREATOR:
        await tx.contentCreatorProfile.upsert({
          where: { profileId },
          update: {
            creatorCategory: (dto.creator?.creatorCategory as any) ?? undefined,
            youtubeChanel: dto.creator?.youtubeChanel ?? undefined,
            portfolioWebsite: dto.creator?.portfolioWebsite ?? undefined,
          },
          create: {
            profileId,
            creatorCategory:
              (dto.creator?.creatorCategory as any) ??
              ContentCategory.PHOTOGRAPHY,
            youtubeChanel: dto.creator?.youtubeChanel ?? null,
            portfolioWebsite: dto.creator?.portfolioWebsite ?? null,
          },
        });
        break;

      case ProfileType.PRO_BUSSINESS: {
        if (!dto.business?.businessName || !dto.business?.location) {
          throw new BadRequestException(
            'businessName and location are required for BUSINESS profile',
          );
        }
        await tx.businessProfile.upsert({
          where: { profileId },
          update: {
            businessCategory:
              (dto.business.businessCategory as any) ?? undefined,
            businessName: dto.business.businessName,
            location: dto.business.location,
          },
          create: {
            profileId,
            businessCategory:
              (dto.business.businessCategory as any) ??
              BusinessCategory.Detailling_Care,
            businessName: dto.business.businessName,
            location: dto.business.location,
          },
        });
        break;
      }

      case ProfileType.PRO_DRIVER: {
        if (!dto.proDriver?.location) {
          throw new BadRequestException(
            'location is required for PRO_DRIVER profile',
          );
        }
        await tx.proDriverProfile.upsert({
          where: { profileId },
          update: {
            racingDiscipline:
              (dto.proDriver.racingDiscipline as any) ?? undefined,
            location: dto.proDriver.location,
          },
          create: {
            profileId,
            racingDiscipline:
              (dto.proDriver.racingDiscipline as any) ?? RacingType.GT_Racing,
            location: dto.proDriver.location,
          },
        });
        break;
      }

      case ProfileType.SIM_RACING_DRIVER: {
        const sim = await tx.simRacingProfile.upsert({
          where: { profileId },
          update: {},
          create: { profileId },
        });

        const payload = dto.simRacing;

        if (payload?.hardwareSetup) {
          await tx.hardwareSetup.upsert({
            where: { simRacingId: sim.id },
            update: { ...payload.hardwareSetup },
            create: { simRacingId: sim.id, ...payload.hardwareSetup },
          });
        }

        if (payload?.displayAndPcSetup) {
          await tx.displayAndPcSetup.upsert({
            where: { simRacingId: sim.id },
            update: { ...payload.displayAndPcSetup },
            create: { simRacingId: sim.id, ...payload.displayAndPcSetup },
          });
        }

        if (payload?.drivingAssistant) {
          await tx.drivingAssistant.upsert({
            where: { simRacingId: sim.id },
            update: { ...payload.drivingAssistant },
            create: { simRacingId: sim.id, ...payload.drivingAssistant },
          });
        }

        if (payload?.racing) {
          await tx.racing.upsert({
            where: { simRacingId: sim.id },
            update: { ...payload.racing },
            create: { simRacingId: sim.id, ...payload.racing },
          });
        }

        if (payload?.setupDescription) {
          await tx.setupDescriptionPhoto.upsert({
            where: { simRacingId: sim.id },
            update: { ...payload.setupDescription },
            create: { simRacingId: sim.id, ...payload.setupDescription },
          });
        }
        break;
      }

      default:
        throw new BadRequestException('Invalid profile type');
    }
  }

  async deleteProfileType(
    profileId: string,
    currentUserId: string,
    profileType: ProfileType,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const profile = await tx.profile.findUnique({
        where: { id: profileId },
        include: {
          spotter: true,
          owner: true,
          creator: true,
          business: true,
          proDriver: true,
          simRacing: true,
        },
      });

      if (!profile) throw new NotFoundException('Profile not found');
      if (profile.userId !== currentUserId)
        throw new ForbiddenException('No access');

      switch (profileType) {
        case ProfileType.SPOTTER:
          await tx.spotterProfile.deleteMany({ where: { profileId } });
          break;

        case ProfileType.OWNER:
          await tx.ownerProfile.deleteMany({ where: { profileId } });
          break;

        case ProfileType.CONTENT_CREATOR:
          await tx.contentCreatorProfile.deleteMany({ where: { profileId } });
          break;

        case ProfileType.PRO_BUSSINESS:
          await tx.businessProfile.deleteMany({ where: { profileId } });
          break;

        case ProfileType.PRO_DRIVER:
          await tx.proDriverProfile.deleteMany({ where: { profileId } });
          break;

        case ProfileType.SIM_RACING_DRIVER:
          await tx.simRacingProfile.deleteMany({ where: { profileId } });
          break;

        default:
          throw new BadRequestException('Invalid profile type');
      }

      const after = await tx.profile.findUnique({
        where: { id: profileId },
        include: {
          spotter: true,
          owner: true,
          creator: true,
          business: true,
          proDriver: true,
          simRacing: true,
        },
      });

      if (!after) throw new NotFoundException('Profile not found');

      const existingTypes = this.detectExistingTypes(after);

      // ✅ if no type exists => activeType should be null
      // ✅ if activeType was deleted (or invalid) => set to first available
      const nextActive =
        existingTypes.length === 0
          ? null
          : existingTypes.includes(after.activeType as any)
            ? after.activeType
            : existingTypes[0];

      await tx.profile.update({
        where: { id: profileId },
        data: { activeType: nextActive },
      });

      return tx.profile.findUnique({
        where: { id: profileId },
        include: this.profileInclude(),
      });
    });
  }

  async getMyProfiles(userId: string) {
    return this.prisma.profile.findMany({
      where: { userId },
    });
  }

  async switchProfileType(profileId: string, type: Type) {
    const profile = await this.prisma.profile.findUnique({
      where: { id: profileId },
      include: {
        spotter: true,
        owner: true,
        creator: true,
        business: true,
        proDriver: true,
        simRacing: true,
      },
    });

    if (!profile) {
      throw new NotFoundException('Profile not found');
    }

    const profilePropertyMap: Record<Type, keyof typeof profile> = {
      SPOTTER: 'spotter',
      OWNER: 'owner',
      CONTENT_CREATOR: 'creator',
      PRO_BUSSINESS: 'business',
      PRO_DRIVER: 'proDriver',
      SIM_RACING_DRIVER: 'simRacing',
    };

    const property = profilePropertyMap[type];

    if (!profile[property]) {
      throw new BadRequestException(`${type} profile not created yet`);
    }

    return this.prisma.profile.update({
      where: { id: profileId },
      data: {
        activeType: type,
      },
    });
  }

  private detectExistingTypes(profile: any): Type[] {
    const types: Type[] = [];

    if (profile.spotter) types.push(Type.SPOTTER);
    if (profile.owner) types.push(Type.OWNER);
    if (profile.creator) types.push(Type.CONTENT_CREATOR);
    if (profile.business) types.push(Type.PRO_BUSSINESS);
    if (profile.proDriver) types.push(Type.PRO_DRIVER);
    if (profile.simRacing) types.push(Type.SIM_RACING_DRIVER);

    return types;
  }

  private shouldCreateDefaultGarage(type: ProfileType) {
    return (
      type === ProfileType.OWNER ||
      type === ProfileType.PRO_DRIVER ||
      type === ProfileType.CONTENT_CREATOR
    );
  }

  private async ensureDefaultGarage(tx: any, profileId: string) {
    const existing = await tx.garage.findFirst({
      where: { profileId },
      select: { id: true },
    });

    if (existing) return;

    await tx.garage.create({
      data: {
        profileId,
        garageName: 'My Garage',
        description: null,
        location: null,
      },
    });
  }
}
