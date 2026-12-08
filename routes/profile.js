const express = require('express');
const prisma = require("../db");
const router = express.Router()
const jwt = require('jsonwebtoken');
const bcrypt = require("bcryptjs")
const { SPRINT_SLOTS } = require('../cron/sprint.js');
const { markNotificationsRead } = require('../utils/notifyUser.js');
const getProfileRecommendations = require("../utils/recommenders/getProfileRecommendations.js");
const optionalAuth = require('../middleware/optionalAuth.js');
const attachBlockedProfiles = require('../middleware/attechBlockedProfiles.js');
const client = require('../utils/algoliaClient.js');
const indexNames = require('../utils/indexNames.js');
const createNewProfileForUser = require('../utils/createNewProfileForUser.js');



function getActiveProfileId(req, res) {
  const profileId = req.user?.profiles?.[0]?.id;
  if (!profileId) {
    return res.status(403).json({ error: "No active profile" });
   
  }
  return profileId;
}
module.exports = function (authMiddleware){
    const withOptionalBlocks = [optionalAuth, attachBlockedProfiles];
    router.get("/",withOptionalBlocks,async (req,res)=>{
       const blockedIds = Array.isArray(req.blockedProfileIds) ? req.blockedProfileIds : [];

    const profiles = await prisma.profile.findMany({
      where: {
        isPrivate: false,
        ...(blockedIds.length ? { id: { notIn: blockedIds } } : {}),
      },
    });
        return res.status(200).json({profiles:profiles})
    })
    router.get("/me", authMiddleware, async (req, res) => {
  try {
    const userId = req.user.id;

    const profile = await prisma.profile.findFirst({
      where: {
        userId
      },
      include: {
        location: true,

        user: {
          select: {
            id: true,
            termsAcceptedAt: true,
            termsVersion: true,
            lastLogin: true
          }
        },

        hashtag: {
          include: {
            hashtag: true
          }
        },

        profileToCollections: {
          include: {
            collection: {
              include: {
                childCollections: {
                  select: {
                    childCollection: {
                      select: {
                        id: true,
                        title: true,
                        type: true
                      }
                    }
                  }
                },

                storyIdList: {
                  select: {
                    id: true,
                    storyId: true,
                    story: {
                      select: {
                        id: true,
                        title: true,
                        data: true,
                        description: true,
                        type: true
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    });

    return res.status(200).json({
      profile
    });

  } catch (error) {
    console.error("PROTECTED ERROR:", error);

    return res.status(500).json({
      error: "Internal server error"
    });
  }
});
    // getCurrentProfile

//     router.post("/",async(req,res)=>{
//       const { email, googleId, password, username, profilePicture, selfStatement, privacy, termsVersion, termsAcceptedAt } = req.body
//         try{
           
           
//   const authHeader = req.headers.authorization;
// if (!authHeader?.startsWith("Bearer ")) {
//   return res.status(401).json({ error: "Missing token" });
// }
// const decoded = jwt.verify(authHeader.split(" ")[1], process.env.JWT_SECRET);
//             if(decoded.applicantId){
//                 if (!termsVersion || !termsAcceptedAt) {
//                 return res.status(400).json({ error: new Error("Terms of Service must be accepted") })
//             }
//             const hashedPassword = await bcrypt.hash(password, 10);
    
//                        const user = await prisma.user.update({
//                 where: {
//                     id: decoded.applicantId
//                 }, data: {
//                     googleId: googleId,
//                     password: hashedPassword,
//                     verified: true,
//                     termsVersion: termsVersion,
//                     termsAcceptedAt: new Date(termsAcceptedAt)
//                 }
//             })
   
//     try{ 
//    const profile =    createNewProfileForUser({username,profilePicture,selfStatement,isPrivate:privacy,userId:user.id,writingSprintSlots:})

//         const verifiedToken = jwt.sign({ userId: user.id }, process.env.JWT_SECRET, { expiresIn: '23h' });

// client.saveObject({indexName:indexNames.profile,body:{
//   objectID:profile.id,
//   username:profile.username,
//   type:"profile"
// }})
//         return res.json({ profile: profile, token: verifiedToken, termsVersion: user.termsVersion })
//  } catch (error) {
//                 return res.status(409).json({ error: new Error("Username already taken") })
//             }
//         } else {
//             throw new Error("User not found")
//         }
//     } catch (error) {
//         console.log(error)
//         return res.status(409).json({ error })
//     }
    
    
//     })
    
router.post("/", async (req, res) => {
  const {
    password,
    googleId,
    username,
    selfStatement,
    privacy,
    termsVersion,
    termsAcceptedAt,
    writingSprintSlots,
  } = req.body;

  try {
    // Validate approval token.
    const authHeader = req.headers.authorization;

    if (!authHeader?.startsWith("Bearer ")) {
      return res.status(401).json({
        error: "Missing token",
      });
    }

    const decoded = jwt.verify(
      authHeader.split(" ")[1],
      process.env.JWT_SECRET
    );

    if (!decoded.applicantId) {
      return res.status(401).json({
        error: "Invalid registration token",
      });
    }

    // Validate terms acceptance.
    const acceptedAt = new Date(termsAcceptedAt);

    if (
      !termsVersion ||
      !termsAcceptedAt ||
      Number.isNaN(acceptedAt.getTime())
    ) {
      return res.status(400).json({
        error: "Terms of Service must be accepted",
      });
    }

    if (!password && !googleId) {
      return res.status(400).json({
        error: "A password or Google account is required",
      });
    }

    // Prepare account credentials.
    const hashedPassword = password
      ? await bcrypt.hash(password, 10)
      : undefined;

    // Update the approved applicant.
    const user = await prisma.user.update({
      where: {
        id: decoded.applicantId,
      },
      data: {
        googleId: googleId || undefined,
        password: hashedPassword,
        verified: true,
        termsVersion,
        termsAcceptedAt: acceptedAt,
      },
    });

    // Create profile and default collections.
    // The helper also associates existing device tokens.
    const profile = await createNewProfileForUser({
      username,
      selfStatement,
      isPrivate: privacy ?? false,
      userId: user.id,
      writingSprintSlots: writingSprintSlots || [],
    });

    // Add profile to search index.
    try {
      await client.saveObject({
        indexName: indexNames.profile,
        body: {
          objectID: profile.id,
          username: profile.username,
          type: "profile",
        },
      });
    } catch (indexError) {
      console.error("PROFILE_SEARCH_INDEX_ERROR:", indexError);
    }

    // Issue authenticated session token.
    const verifiedToken = jwt.sign(
      { userId: user.id },
      process.env.JWT_SECRET,
      { expiresIn: "23h" }
    );

    return res.json({
      profile,
      token: verifiedToken,
      termsVersion: user.termsVersion,
    });

  } catch (error) {
    console.error("REGISTRATION_ERROR:", error);

    if (
      error?.code === "P2002" &&
      error?.meta?.target?.includes("username")
    ) {
      return res.status(409).json({
        error: "Username already taken",
      });
    }

    if (error?.code === "P2025") {
      return res.status(404).json({
        error: "Approved applicant not found",
      });
    }

    return res.status(500).json({
      error: "Unable to complete registration",
    });
  }
});
const getNotificationSlot = () => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());

  const hour = Number(parts.find((part) => part.type === "hour").value);
  const minute = Number(parts.find((part) => part.type === "minute").value);

  const currentMinutes = hour * 60 + minute;

  if (currentMinutes < 9 * 60) {
    return "MORNING";
  }

  if (currentMinutes < 11 * 60 + 30) {
    return "MIDDAY";
  }

  if (currentMinutes < 16 * 60) {
    return "AFTERNOON";
  }

  // Registration after 4 PM receives the next morning's slot.
  return "MORNING";
};
// =====================================================
// DEVICE TOKEN HELPERS
// =====================================================

function getCleanDeviceToken(token) {
  if (typeof token !== "string" || !token.trim()) {
    return null;
  }

  return token.trim();
}

async function associateDeviceToken(token, userId, profileId = null) {
  return prisma.deviceToken.updateMany({
    where: {
      token,
      OR: [
        { userId: null },
        { userId },
      ],
    },
    data: {
      userId,
      ...(profileId ? { profileId } : {}),
    },
  });
}
// =====================================================
// REGISTER DEVICE TOKEN
// Public: works before application submission or login.
// =====================================================
// =====================================================
// REGISTER DEVICE TOKEN
// Public: called when the native app registers for push.
// =====================================================


router.post(
  "/device-token/associate",
  authMiddleware,
  async (req, res) => {
    try {
      const userId = req.user?.id;
      const cleanToken = getCleanDeviceToken(req.body?.token);
      const cleanPreviousToken = getCleanDeviceToken(
        req.body?.previousToken
      );
      const { platform } = req.body || {};

      if (!userId) {
        return res.status(401).json({
          error: "Authentication required.",
        });
      }

      if (!cleanToken) {
        return res.status(400).json({
          error: "Missing or invalid device token.",
        });
      }

      if (!["ios", "android"].includes(platform)) {
        return res.status(400).json({
          error: "Unsupported device platform.",
        });
      }

      // Resolve the profile from the authenticated user.
      const profile = await prisma.profile.findFirst({
        where: { userId },
        select: { id: true },
      });

      if (!profile?.id) {
        return res.status(403).json({
          error: "Authenticated profile required.",
        });
      }

      await prisma.$transaction(async (tx) => {
        // Remove an old token only if it belongs to this user.
        if (
          cleanPreviousToken &&
          cleanPreviousToken !== cleanToken
        ) {
          await tx.deviceToken.deleteMany({
            where: {
              token: cleanPreviousToken,
              userId,
            },
          });
        }

        // Create the token if it doesn't exist.
        // Otherwise, update its ownership and profile association.
        await tx.deviceToken.upsert({
          where: {
            token: cleanToken,
          },

          create: {
            token: cleanToken,
            platform,
            userId,
            profileId: profile.id,
            notificationSlot: getNotificationSlot(),
          },

          update: {
            platform,
            userId,
            profileId: profile.id,
          },
        });
      });

      return res.json({
        success: true,
        registered: true,
        associated: true,
        profileId: profile.id,
      });

    } catch (error) {
      console.error(
        "DEVICE_TOKEN_ASSOCIATION_ERROR:",
        error
      );

      return res.status(500).json({
        error: "Failed to associate device token.",
      });
    }
  }
);
// =====================================================
// ASSOCIATE DEVICE WITH AUTHENTICATED USER
// Called after login or account creation.
// =====================================================
router.patch("/notifications/read", authMiddleware, async (req, res) => {
  try {
    const profileId = getActiveProfileId(req, res);
    if (!profileId) return;

    const profile = await markNotificationsRead(profileId);

    return res.json({
      message: "Notifications marked as read",
      lastNotified: profile.lastNotified,
    });
  } catch (err) {
    console.error("[PATCH /notifications/read]", err);

    return res.status(500).json({
      error: err.message || "Unable to mark notifications as read.",
    });
  }
});
router.post("/device-token/associate", authMiddleware, async (req, res) => {
  try {
    const cleanToken = getCleanDeviceToken(req.body.token);
    const userId = req.user?.id;

    if (!cleanToken) {
      return res.status(400).json({
        error: "Missing or invalid device token",
      });
    }

    if (!userId) {
      return res.status(401).json({
        error: "Unauthorized",
      });
    }

    const profileId = req.user?.profiles?.[0]?.id || null;

    const result = await associateDeviceToken(
      cleanToken,
      userId,
      profileId
    );

    if (result.count === 0) {
      const device = await prisma.deviceToken.findUnique({
        where: { token: cleanToken },
        select: { userId: true },
      });

      if (!device) {
        return res.status(404).json({
          error: "Device token has not been registered",
        });
      }

      return res.status(409).json({
        error: "Device token is already associated with another user",
      });
    }

    return res.json({
      success: true,
      associated: true,
    });
  } catch (error) {
    console.error("DEVICE_TOKEN_ASSOCIATION_ERROR:", error);

    return res.status(500).json({
      error: "Failed to associate device",
    });
  }
});
// router.patch("/notifications/read", authMiddleware, async (req, res) => {
//   try {
//  const profileId = getActiveProfileId(req, res);
// if (!profileId) return;

//     await markNotificationsRead(profileId);

//     return res.json({ message: "Notifications marked as read" });
//   } catch (err) {
//     console.log(err);
//     return res.status(500).json({ error: err });
//   }
// });
// Get Friend's Profile
    router.get("/protected/:id",authMiddleware,async (req,res)=>{
        try{
       const currentUserId = req.user?.profiles?.[0]?.id;
    if (!currentUserId) {
      return res.status(403).json({ error: "No active profile" });
    }
     
const profile = await prisma.profile.findFirst({
  where: {
    id: req.params.id
  },
  include: {
    followers:{
        where:{
            followerId:{equals:currentUserId}
        }
    },
    following:{
        where:{
            followingId:{equals: currentUserId}
        }
    },
    location: true,
stories:{
    orderBy:{
        updated:"desc"
    },
    where:{
        
        OR:[{isPrivate:{equals:false}}]
    },take:100

},
    collections: {
      where: {
        
        OR: [
          { isPrivate:false },
          {
            roles: {
              some: {
                profileId: {equals:currentUserId}
              }
            }
          }
        ]},take:100,
      orderBy:{
        updated:"desc"
      }
    },
    
    _count:{
        select:{
            followers:true,
            following:true
        }
    }
   
  }
});

        return res.status(200).json({profile:profile})

    }catch(err){
     console.log(err)
        return res.status(409).json({error:err})
    }
    })

router.get("/collections/protected", authMiddleware, async (req, res) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({
        message: "Authentication required.",
      });
    }

    const profile = await prisma.profile.findFirst({
      where: {
        userId,
      },
      select: {
        id: true,
      },
    });

    if (!profile) {
      return res.status(403).json({
        message: "No profile found.",
      });
    }

    const profileId = profile.id;
    const type = req.query.type;

    const search = String(req.query.search ?? "").trim();

    const parsedSkip = Number.parseInt(req.query.skip, 10);
    const parsedTake = Number.parseInt(req.query.take, 10);

    const skip = Number.isFinite(parsedSkip)
      ? Math.max(0, parsedSkip)
      : 0;

    const take = Number.isFinite(parsedTake)
      ? Math.min(Math.max(parsedTake, 1), 100)
      : 50;

    // Match stories by title or description.
    const storySearchWhere = search
      ? {
          
          OR: [
            
            
            {
              title: {
                contains: search,
                mode: "insensitive",
              },
            },
            {
              description: {
                contains: search,
                mode: "insensitive",
              },
            },
          ],
        }
      : undefined;

    // Only include collections containing matching stories.
    const where = {
      profileId,
      ...(type ? { type } : {}),
      ...(storySearchWhere
        ? {
            collection: {
              is: {
                storyIdList: {
                  some: {
                    story: {
                      is: storySearchWhere,
                    },
                  },
                },
              },
            },
          }
        : {}),
    };

    const [items, totalCount] = await Promise.all([
    
      prisma.profileToCollection.findMany({
        where,
        skip,
        take,
        orderBy: {
          created: "desc",
        },
        include: {
          collection: {
            include: {
              childCollections: {
                select: {
                  childCollection: {
                    select: {
                      id: true,
                      title: true,
                      type: true,
                    },
                  },
                },
              },
              storyIdList: {
                ...(storySearchWhere
                  ? {
                      where: {
                        story: {
                          is: storySearchWhere,
                        },
                      },
                    }
                  : {}),
                orderBy: {
                  index: "asc",
                },
                select: {
                  id: true,
                  storyId: true,
                  index: true,
                  story: {
                    select: {
                      id: true,
                      title: true,
                      description: true,
                      type: true,
                    },
                  },
                },
              },
            },
          },
        },
      }),

      prisma.profileToCollection.count({
        where,
      }),
    ]);

    return res.status(200).json({
      items,
      skip,
      take,
      totalCount,
      hasMore: skip + items.length < totalCount,
    });
  } catch (error) {
    console.error(
      "GET /profile/collections/protected error:",
      error
    );

    return res.status(500).json({
      error: "Internal server error",
    });
  }
});
router.get("/:id", async (req, res) => {
  try {
    const { id } = req.params;

    if (!id) {
      return res.status(400).json({
        success: false,
        message: "A profile ID is required.",
        error: "MISSING_PROFILE_ID",
      });
    }

    const profile = await prisma.profile.findUnique({
      where: { id },
      include: {
        location: true,
        _count: {
          select: {
            followers: true,
            following: true,
          },
        },
        stories: {
          where: {
            isPrivate: false,
          },
        },
        collections: {
          where: {
            isPrivate: false,
          },
        },
      },
    });

    // Profile does not exist
    if (!profile) {
      return res.status(404).json({
        success: false,
        message: "This profile could not be found.",
        error: "PROFILE_NOT_FOUND",
      });
    }

    // Profile exists but is private
    if (profile.isPrivate) {
      return res.status(200).json({
        success: true,
        isPrivate: true,
        message: "This profile is private.",
        profile: {
          id: profile.id,
          username: profile.username,
          profilePic: profile.profilePic,
          isPrivate: true,
        },
      });
    }

    // Public profile
    return res.status(200).json({
      success: true,
      isPrivate: false,
      message: "Profile retrieved successfully.",
      profile,
    });

  } catch (err) {
    console.error("GET PUBLIC PROFILE ERROR:", err);

    return res.status(500).json({
      success: false,
      message: "Something went wrong while retrieving this profile.",
      error: "PROFILE_FETCH_FAILED",
    });
  }
});



router.patch("/me", authMiddleware, async (req, res) => {
  const {
    username,
    profilePicture,
    selfStatement,
    privacy,
    location,
    writingSprintSlots,
  } = req.body;

  const profileId = req.user?.profiles?.[0]?.id;

  if (!profileId) {
    return res.status(400).json({
      message: "Missing profile id.",
    });
  }


  try {
    const validSlotIds = Object.keys(SPRINT_SLOTS);

    const sanitizedSlots = Array.isArray(writingSprintSlots)
      ? writingSprintSlots.filter((slot) =>
          validSlotIds.includes(slot)
        )
      : undefined;

let locationUpdate = {};
if(!!location && !!location?.id){


if (location === null) {
  // User explicitly chose to remove their location.
  locationUpdate = {
    location: {
      disconnect: true,
    },
  };
} else if (location !== undefined) {
  // User provided a location.
  if (
    location.latitude == null ||
    location.longitude == null
  ) {
    return res.status(400).json({
      message: "Please provide valid location coordinates.",
    });
  }

  const locale = await prisma.location.upsert({
    where: {
      location_coords: {
        latitude: location.latitude,
        longitude: location.longitude,
      },
    },
    update: {
      city: location.city,
      latitude: location.latitude,
      longitude: location.longitude,
    },
    create: {
      city: location.city,
      latitude: location.latitude,
      longitude: location.longitude,
    },
  });

  locationUpdate = {
    location: {
      connect: { id: locale.id },
    },
  };
}
}
    const includeBlock = {
      location: true,
      likedStories: true,
      historyStories: true,
      collectionHistory: true,
      collections: true,
      stories: true,
      followers: true,
    };

    const sharedData = {
      ...(username !== undefined && {
        username: username?.toLowerCase(),
      }),
      ...(profilePicture !== undefined && {
        profilePic: profilePicture,
      }),
      ...(selfStatement !== undefined && {
        selfStatement,
      }),
      ...(privacy !== undefined && {
        isPrivate: privacy,
      }),
      ...(sanitizedSlots !== undefined && {
        writingSprintSlots: sanitizedSlots,
      }),
     ...locationUpdate,
    };

    const profile = await prisma.profile.update({
      where: { id: profileId },
      data: sharedData,
      include: includeBlock,
    });

    // Search indexing must not invalidate a successful profile update.
    try {
      await client.partialUpdateObject({
        indexName: indexNames.profile,
        objectID: profile.id,
        attributesToUpdate: {
          username: profile.username,
        },
      });
    } catch (indexError) {
      console.error("Profile search-index update failed:", indexError);
    }

    return res.json({ profile });

  } catch (error) {
    console.error("Profile update failed:", error);

    if (error.code === "P2002") {
      return res.status(409).json({
        message: "Username already taken.",
        code: "USERNAME_TAKEN",
      });
    }

    return res.status(500).json({
      message: "Unable to update profile.",
      error: error.message,
    });
  }
});



router.delete("/me", authMiddleware, async (req, res) => {
  const profile = req.user?.profiles[0];
  try {
    const stories = await prisma.story.findMany({
      where: { authorId: profile.id },
      select: { id: true }
    });
    const storyIds = stories.map(s => s.id);

    // Junction tables and relations first
    await prisma.comment.deleteMany({ where: { profileId: profile.id } });
    await prisma.hashtagStory.deleteMany({ where: { profileId: profile.id } });
    await prisma.hashtagComment.deleteMany({ where: { profileId: profile.id } });
    await prisma.hashtagCollection.deleteMany({ where: { profileId: profile.id } });
    await prisma.userStoryLike.deleteMany({ where: { profileId: profile.id } });
    await prisma.userStoryHistory.deleteMany({ where: { profileId: profile.id } });
    await prisma.userCollectionHistory.deleteMany({ where: { profileId: profile.id } });
    await prisma.roleToStory.deleteMany({ where: { profileId: profile.id } });
    await prisma.roleToCollection.deleteMany({ where: { profileId: profile.id } });
    await prisma.storyToCollection.deleteMany({ where: { profileId: profile.id } });
    await prisma.collectionToCollection.deleteMany({ where: { profileId: profile.id } });
    await prisma.profileToCollection.deleteMany({ where: { profileId: profile.id } });
    await prisma.follow.deleteMany({
      where: {
        OR: [
          { followerId: profile.id },
          { followingId: profile.id }
        ]
      }
    });
    await prisma.hashtagFollower.deleteMany({ where: { followerId: profile.id } });
    await prisma.notification.deleteMany({ where: { profileId: profile.id } });
    await prisma.message.deleteMany({ where: { senderId: profile.id } });
    await prisma.deviceToken.deleteMany({ where: { profileId: profile.id } });

    // Stories and collections
    if (storyIds.length > 0) {
      await prisma.story.deleteMany({ where: { authorId: profile.id } });
    }
    await prisma.collection.deleteMany({ where: { profileId: profile.id } });

    // Referrals on user
    await prisma.referralUse.deleteMany({ where: { userId: req.user.id } });
    await prisma.referral.deleteMany({ where: { createdById: req.user.id } });

    // Profile then user last
    await prisma.profile.delete({ where: { id: profile.id } });
    await prisma.user.delete({ where: { id: req.user.id } });
await client.deleteObject({
      indexName:indexNames.profile,
      objectID:profile.id
      
      
  
    })
    return res.status(200).json({ message: "Account deleted successfully" });
  } catch (error) {
    console.error("Delete account error:", error);
    return res.status(500).json({ error: "Failed to delete account" });
  }
});

router.get("/:profileId/recommendations", async (req, res) => {
  try {
    const { profileId } = req.params;
  const limitNum = Number(req.query.limit) || 10;
const recommendations = await getProfileRecommendations(profileId, limitNum);

   return res.json({ profiles:recommendations });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Failed to fetch recommendations" });
  }
});


router.get("/me/alert", authMiddleware, async (req, res) => {
  try {
    const profId = req.user?.profiles?.[0]?.id;

    if (!profId) {
      return res.status(403).json({
        error: "No active profile",
      });
    }

    const skip = Math.max(
      0,
      Number.parseInt(req.query.skip, 10) || 0
    );

    const requestedTake = Number.parseInt(req.query.take, 10) || 10;
    const take = Math.min(50, Math.max(1, requestedTake));

    const profile = await prisma.profile.findUnique({
      where: { id: profId },
      select: {
        id: true,
        lastNotified: true,
        lastActive: true,
      },
    });

    if (!profile) {
      return res.status(404).json({
        error: "Profile not found",
      });
    }

    const lastNotified = profile.lastNotified
      ? new Date(profile.lastNotified)
      : new Date(0);

    // --------------------------------------------------
    // ACTIVITY: COLLECTIONS
    // --------------------------------------------------

    const collections = await prisma.collection.findMany({
      where: {
        roles: {
          some: {
            profileId: profId,
            approved: true,
          },
        },
        type: {
          not: "feedback",
        },
      },
      include: {
        profile: true,
        roles: {
          where: {
            profileId: profId,
            approved: true,
          },
        },
        storyIdList: {
          include: {
            story: {
              include: {
                author: true,
              },
            },
          },
        },
      },
    });

    // --------------------------------------------------
    // ACTIVITY: FOLLOWING
    // --------------------------------------------------

    const following = await prisma.follow.findMany({
      where: {
        followerId: profId,
        approved: true,
      },
      include: {
        following: {
          include: {
            stories: {
              where: {
                OR: [
                  {
                    betaReaders: {
                      some: {
                        profileId: profId,
                        approved: true,
                      },
                    },
                  },
                  {
                    isPrivate: false,
                  },
                ],
              },
              orderBy: {
                created: "desc",
              },
              include: {
                collections: {
                  where: {
                    collection: {
                      OR: [
                        {
                          roles: {
                            some: {
                              profileId: profId,
                              approved: true,
                            },
                          },
                        },
                        {
                          isPrivate: false,
                        },
                      ],
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    // --------------------------------------------------
    // ACTIVITY: FOLLOWERS
    // --------------------------------------------------

    const followers = await prisma.follow.findMany({
      where: {
        followingId: profId,
        approved: true,
      },
      include: {
        follower: true,
      },
    });

    // --------------------------------------------------
    // ACTIVITY: COMMENTS
    // --------------------------------------------------

    const comments = await prisma.comment.findMany({
      where: {
        story: {
          authorId: profId,
        },
      },
      orderBy: {
        updated: "desc",
      },
      include: {
        profile: true,
        story: {
          include: {
            author: true,
          },
        },
      },
    });

    // --------------------------------------------------
    // REQUESTS: FOLLOW / PROFILE ACCESS
    // --------------------------------------------------

    const pendingFollows = await prisma.follow.findMany({
      where: {
        followingId: profId,
        approved: false,
      },
      include: {
        follower: {
          select: {
            id: true,
            username: true,
            profilePic: true,
            profilePictureId: true,
          },
        },
      },
      orderBy: {
        created: "desc",
      },
    });

    // --------------------------------------------------
    // REQUESTS: STORY ACCESS
    // --------------------------------------------------

    const pendingStoryRoles = await prisma.roleToStory.findMany({
      where: {
        approved: false,
        story: {
          is: {
            authorId: profId,
          },
        },
      },
      include: {
        profile: {
          select: {
            id: true,
            username: true,
            profilePic: true,
            profilePictureId: true,
          },
        },
        story: {
          select: {
            id: true,
            title: true,
          },
        },
      },
      orderBy: {
        created: "desc",
      },
    });

    // --------------------------------------------------
    // REQUESTS: COLLECTION ACCESS
    // --------------------------------------------------

    const pendingCollectionRoles =
      await prisma.roleToCollection.findMany({
        where: {
          approved: false,
          collection: {
            is: {
              profileId: profId,
            },
          },
        },
        include: {
          profile: {
            select: {
              id: true,
              username: true,
              profilePic: true,
              profilePictureId: true,
            },
          },
          collection: {
            select: {
              id: true,
              title: true,
            },
          },
        },
        orderBy: {
          created: "desc",
        },
      });

    // --------------------------------------------------
    // NORMALIZE ACCESS REQUESTS
    // --------------------------------------------------

    const accessRequests = [
      ...pendingFollows.map((follow) => ({
        id: follow.id,
        type: "follow",
        requester: follow.follower,
        resource: {
          id: follow.followingId,
          title: "Your profile",
          type: "profile",
        },
        created: follow.created,
        approved: false,
      })),

      ...pendingStoryRoles.map((role) => ({
        id: role.id,
        type: "story",
        requester: role.profile,
        resource: {
          id: role.story.id,
          title: role.story.title,
          type: "story",
        },
        requestedRole: role.role,
        created: role.created,
        approved: false,
      })),

      ...pendingCollectionRoles.map((role) => ({
        id: role.id,
        type: "collection",
        requester: role.profile,
        resource: {
          id: role.collection.id,
          title: role.collection.title,
          type: "collection",
        },
        requestedRole: role.role,
        created: role.created,
        approved: false,
      })),
    ];

    // --------------------------------------------------
    // BUILD COMBINED NOTIFICATION FEED
    // --------------------------------------------------

    const notifications = [];
    const seen = new Set();

    const push = (itemId, notification) => {
      if (!itemId || seen.has(itemId)) return;

      seen.add(itemId);

      const date = notification.date || notification.created || null;
      const timestamp = date ? new Date(date).getTime() : NaN;

      notifications.push({
        ...notification,
        itemId,
        date,
       isRead:
  notification.type === "accessRequest"
    ? false
    : Number.isFinite(timestamp) &&
      timestamp <= lastNotified.getTime(),
      });
    };

    // Collection updates: retain the most recent story per collection.
    collections.forEach((collection) => {
      const storyEntries = [...(collection.storyIdList || [])]
        .filter((entry) => entry?.story)
        .sort((a, b) => {
          const dateA = new Date(
            a.story.updated ||
              a.story.created ||
              a.created ||
              0
          ).getTime();

          const dateB = new Date(
            b.story.updated ||
              b.story.created ||
              b.created ||
              0
          ).getTime();

          return dateB - dateA;
        });

      const latestStory = storyEntries[0]?.story;

      if (!latestStory) return;

      const date =
        latestStory.updated ||
        latestStory.created ||
        storyEntries[0]?.created;

      push(`collection:${collection.id}:${latestStory.id}`, {
        type: "collection",
        item: latestStory,
        collection,
        date,
      });
    });

    // Comments on the current user's stories.
    comments.forEach((comment) => {
      push(`comment:${comment.id}`, {
        type: "comment",
        item: comment,
        date: comment.updated || comment.created,
      });
    });

    // Approved new followers.
    followers.forEach((follow) => {
      if (!follow.follower) return;

      push(`follower:${follow.id}`, {
        type: "follower",
        item: follow,
        date: follow.created,
      });
    });

    // New stories from followed profiles.
    following.forEach((follow) => {
      const followedProfile = follow.following;

      (followedProfile?.stories || []).forEach((story) => {
        push(`story:${story.id}`, {
          type: "story",
          item: story,
          profile: followedProfile,
          date: story.created || story.updated,
        });
      });
    });

    // Access requests are part of the same chronological feed.
    accessRequests.forEach((request) => {
      push(`request:${request.type}:${request.id}`, {
        type: "accessRequest",
        request,
        date: request.created,
        isRead: false,
      });
    });

    // --------------------------------------------------
    // SORT AND PAGINATE THE COMBINED FEED
    // --------------------------------------------------

    notifications.sort((a, b) => {
      const dateA = new Date(a.date || 0).getTime();
      const dateB = new Date(b.date || 0).getTime();

      return (
        (Number.isFinite(dateB) ? dateB : 0) -
        (Number.isFinite(dateA) ? dateA : 0)
      );
    });

    const totalCount = notifications.length;
    const items = notifications.slice(skip, skip + take);

    return res.json({
      items,
      totalCount,
      skip,
      take,
      lastNotified: profile.lastNotified,
    });
  } catch (err) {
    console.error("[GET /me/alert]", err);

    return res.status(500).json({
      error: err.message || "Unable to fetch notifications.",
    });
  }
});

// router.get("/me/alert", authMiddleware, async (req, res) => {
//   try {
//     const profId = req.user?.profiles?.[0]?.id;

//     if (!profId) {
//       return res.status(403).json({
//         error: "No active profile",
//       });
//     }

//     const profile = await prisma.profile.findUnique({
//       where: { id: profId },
//       select: {
//         id: true,
//         lastNotified: true,
//         lastActive: true,
//       },
//     });

//     if (!profile) {
//       return res.status(404).json({
//         error: "Profile not found",
//       });
//     }

//     const lastNotified = profile.lastNotified || new Date(0);

//     // --------------------------------------------------
//     // ACTIVITY: COLLECTIONS
//     // --------------------------------------------------

//     const collections = await prisma.collection.findMany({
//       where: {
//         roles: {
//           some: {
//             profileId: profId,
//             approved: true,
//           },
//         },
//         type: {
//           not: "feedback",
//         },
//       },
//       include: {
//         profile: true,
//         roles: {
//           where: {
//             profileId: profId,
//             approved: true,
//           },
//         },
//         storyIdList: {
//           where: {
//             story: {
//               updated: {
//                 gte: lastNotified,
//               },
//             },
//           },
//           include: {
//             story: {
//               include: {
//                 author: true,
//               },
//             },
//           },
//         },
//       },
//     });

//     // --------------------------------------------------
//     // ACTIVITY: FOLLOWING
//     // --------------------------------------------------

//     const following = await prisma.follow.findMany({
//       where: {
//         followerId: profId,
//         approved: true,
//       },
//       include: {
//         following: {
//           include: {
//             stories: {
//               where: {
//                 AND: [
//                   {
//                     OR: [
//                       {
//                         betaReaders: {
//                           some: {
//                             profileId: profId,
//                             approved: true,
//                           },
//                         },
//                       },
//                       {
//                         isPrivate: false,
//                       },
//                     ],
//                   },
//                   {
//                     created: {
//                       gte: lastNotified,
//                     },
//                   },
//                 ],
//               },
//               include: {
//                 collections: {
//                   where: {
//                     collection: {
//                       OR: [
//                         {
//                           roles: {
//                             some: {
//                               profileId: profId,
//                               approved: true,
//                             },
//                           },
//                         },
//                         {
//                           isPrivate: false,
//                         },
//                       ],
//                     },
//                   },
//                 },
//               },
//             },
//           },
//         },
//       },
//     });

//     // --------------------------------------------------
//     // ACTIVITY: FOLLOWERS
//     // --------------------------------------------------

//     const followers = await prisma.follow.findMany({
//       where: {
//         followingId: profId,
//         approved: true,
//       },
//       include: {
//         follower: true,
//       },
//     });

//     // --------------------------------------------------
//     // ACTIVITY: COMMENTS
//     // --------------------------------------------------

//     const comments = await prisma.comment.findMany({
//       where: {
//         AND: [
//           {
//             story: {
//               authorId: profId,
//             },
//           },
//           {
//             updated: {
//               gte: lastNotified,
//             },
//           },
//         ],
//       },
//       include: {
//         profile: true,
//         story: {
//           include: {
//             author: true,
//           },
//         },
//       },
//     });

//     // --------------------------------------------------
//     // REQUESTS: FOLLOW / PROFILE ACCESS
//     // --------------------------------------------------

//     const pendingFollows = await prisma.follow.findMany({
//       where: {
//         followingId: profId,
//         approved: false,
//       },
//       include: {
//         follower: {
//           select: {
//             id: true,
//             username: true,
//             profilePic: true,
//           },
//         },
//       },
//       orderBy: {
//         created: "desc",
//       },
//     });

//     // --------------------------------------------------
//     // REQUESTS: STORY ACCESS
//     // --------------------------------------------------

//     const pendingStoryRoles = await prisma.roleToStory.findMany({
//       where: {
//         approved: false,
//         story: {
//           is: {
//             authorId: profId,
//           },
//         },
//       },
//       include: {
//         profile: {
//           select: {
//             id: true,
//             username: true,
//             profilePic: true,
//           },
//         },
//         story: {
//           select: {
//             id: true,
//             title: true,
//           },
//         },
//       },
//       orderBy: {
//         created: "desc",
//       },
//     });

//     // --------------------------------------------------
//     // REQUESTS: COLLECTION ACCESS
//     // --------------------------------------------------

//     const pendingCollectionRoles =
//       await prisma.roleToCollection.findMany({
//         where: {
//           approved: false,
//           collection: {
//             is: {
//               profileId: profId,
//             },
//           },
//         },
//         include: {
//           profile: {
//             select: {
//               id: true,
//               username: true,
//               profilePic: true,
//             },
//           },
//           collection: {
//             select: {
//               id: true,
//               title: true,
//             },
//           },
//         },
//         orderBy: {
//           created: "desc",
//         },
//       });

//     // --------------------------------------------------
//     // NORMALIZE ACCESS REQUESTS
//     // --------------------------------------------------

//     const accessRequests = [
//       ...pendingFollows.map((follow) => ({
//         id: follow.id,
//         type: "follow",
//         requester: follow.follower,
//         resource: {
//           id: follow.followingId,
//           title: "Your profile",
//           type: "profile",
//         },
//         created: follow.created,
//       })),

//       ...pendingStoryRoles.map((role) => ({
//         id: role.id,
//         type: "story",
//         requester: role.profile,
//         resource: {
//           id: role.story.id,
//           title: role.story.title,
//           type: "story",
//         },
//         requestedRole: role.role,
//         created: role.created,
//       })),

//       ...pendingCollectionRoles.map((role) => ({
//         id: role.id,
//         type: "collection",
//         requester: role.profile,
//         resource: {
//           id: role.collection.id,
//           title: role.collection.title,
//           type: "collection",
//         },
//         requestedRole: role.role,
//         created: role.created,
//       })),
//     ].sort(
//       (a, b) =>
//         new Date(b.created || 0).getTime() -
//         new Date(a.created || 0).getTime()
//     );

//     // --------------------------------------------------
//     // BUILD ACTIVITY NOTIFICATIONS
//     // --------------------------------------------------

//     const notifications = [];
//     const seen = new Set();

//     const push = (itemId, obj) => {
//       if (!seen.has(itemId)) {
//         seen.add(itemId);
//         notifications.push({
//           ...obj,
//           itemId,
//         });
//       }
//     };

//     // Collection story updates
//     collections.forEach((col) => {
//       col.storyIdList.forEach(({ story }) => {
//         if (
//           story.updated &&
//           new Date(story.updated) > new Date(lastNotified)
//         ) {
//           push(story.id, {
//             profileId: profId,
//             title: `Collection Updated: ${col.profile.username}`,
//             body: story.title,
//             created: story.updated,
//           });
//         }
//       });
//     });

//     // New comments
//     comments.forEach((com) => {
//       push(com.id, {
//         profileId: profId,
//         title: `New comment from ${com.profile.username}`,
//         body: com.story.title,
//         created: com.updated,
//       });
//     });

//     // New followers
//     followers.forEach((fol) => {
//       if (
//         fol.created &&
//         new Date(fol.created) >= new Date(lastNotified)
//       ) {
//         push(fol.id, {
//           profileId: profId,
//           title: `New follower: ${fol.follower.username}`,
//           body: "You have a new follower!",
//           created: fol.created,
//         });
//       }
//     });

//     // New stories from followed profiles
//     following.forEach((fol) => {
//       fol.following.stories.forEach((story) => {
//         if (
//           story.created &&
//           new Date(story.created) >= new Date(lastNotified)
//         ) {
//           push(story.id, {
//             profileId: profId,
//             title: `New story from ${fol.following.username}`,
//             body: story.title,
//             created: story.created,
//           });
//         }
//       });
//     });

//     // --------------------------------------------------
//     // UPDATE LAST NOTIFIED
//     // --------------------------------------------------

//     const { seen: seenParam } = req.query;

//     if (seenParam === "true") {
//       await prisma.profile.update({
//         where: {
//           id: profId,
//         },
//         data: {
//           lastNotified: new Date(),
//         },
//       });
//     }

//     // --------------------------------------------------
//     // RESPONSE
//     // --------------------------------------------------
// return res.json({
//   collections,
//   comments,
//   following,
//   followers,
//   accessRequests,
//   lastNotified: profile.lastNotified,
// });

//     // });
//   } catch (err) {
//     console.error("[GET /me/alert]", err);

//     return res.status(500).json({
//       error: err.message || "Unable to fetch notifications.",
//     });
//   }
// });




    router.post("/:id/collection/:colId",async (req,res)=>{
        try{
            const bookmark = await prisma.profileToCollection.create({
                data:{
                    collection:{
                        connect:{
                            id: req.params.colId
                        }
                    },
                    profile:{
                        connect:{
                            id:req.params.id
                        }
                    }
                }

            })

            return res.json({bookmark})
        }catch(err){
            console.log(err)
            return res.status(409).json({error:err})
        }
    })
    return router
    
}
