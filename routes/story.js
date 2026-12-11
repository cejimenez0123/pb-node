const express = require('express');
const prisma = require("../db");
const router = express.Router()
const updateWriterLevelMiddleware = require("../middleware/updateWriterLevelMiddleware")
const fetchEvents = require("../newsletter/fetchEvents");
const checkContent = require('../utils/checkContent.js');
const attachBlockedProfiles = require('../middleware/attechBlockedProfiles.js');
const client = require("../utils/algoliaClient.js")
const optionalAuth = require("../middleware/optionalAuth");
const { getTodaysPrompt } = require('../cron/sprint.js');
const indexNames = require('../utils/indexNames.js');



const recommendStories = async (profileId) => {
    // Fetch user history
    const profile = await prisma.profile.findFirst({where:{
        id:{
            equals:profileId
        }
    },include:{
        historyStories:{
                include:{
                    story:{
                        include:{
                            hashtags:true,
                            author:true
                        }
                    }
                }
        },
        likedStories:{
            include:{
            story:{
                include:{
                    hashtags:true,
                    author:true
                },
        
            }
            }
        },
    }})
let fullList = []
for(let i = 0;i<profile.likedStories.length;i++){
    const recommendations = await prisma.story.findMany({
        where: { 
          isPrivate:false,
          hashtags: { hasSome: profile.likedStories[i]?.hashtags
           } ,
         },select:{
              id:true
          }
      });
      fullList=[...recommendations,...fullList]
}

  
    return fullList.map(rec=>rec.id);
  };
  const getContentBasedScores = async (likedStories) => {
    const scores = {};

    for (const likedStory of likedStories) {
    
      const likedStoryData = await prisma.story.findUnique({
        where: { id: likedStory.storyId },
        include: { hashtags: true },
      });
  
      if (!likedStoryData) continue;
  
      const likedStoryHashtags = likedStoryData.hashtags.map((tag) => tag.hashtagId);
      
    
      const similarStories = await prisma.story.findMany({
        where: {
          hashtags: {
            some:{
                hashtag:{
                    id:{
                        in: likedStoryHashtags
                    }
                }
            }
         
          },
          id: { not: likedStory.storyId }, // Exclude the liked story itself
        },include:{
            hashtags:{
                include:{
                    hashtag:true
                }
            }
        }
      });
  
      // Assign scores to the similar stories
      for (const story of similarStories) {
        if (!scores[story.id]) scores[story.id] = 0;
  
        // Score is based on the number of matching hashtags
        const matchingTags = story.hashtags.filter((tag) =>
          likedStoryHashtags.includes(tag.hashtagId)
        ).length;
        scores[story.id] += matchingTags;
      }
    }
  
    return scores;
  };
  
  const getCollaborativeScores = async (profileId) => {
    const scores = {};
  
    // Find stories liked by the user
    const userLikes = await prisma.userStoryLike.findMany({
      where: { profileId: profileId },
      select: { storyId: true },
    });
    const likedStoryIds = userLikes.map((like) => like.storyId);
  
    // Find other users who liked the same stories
    const similarUsers = await prisma.userStoryLike.findMany({
      where: {
        storyId: { in: likedStoryIds },
        profileId: { not: profileId }, // Exclude the current user
      },
      select: { profileId: true },
    });
    const similarUserIds = [...new Set(similarUsers.map((user) => user.profileId))];
  
    // Get stories liked by similar users
    const similarUserLikes = await prisma.userStoryLike.findMany({
      where: {
        profileId: { in: similarUserIds },
        storyId: { notIn: likedStoryIds }, // Exclude stories already liked by the user
      },
      select: { storyId: true },
    });
  
    // Assign scores based on how many similar users liked each story
    for (const like of similarUserLikes) {
      if (!scores[like.storyId]) scores[like.storyId] = 0;
      scores[like.storyId] += 1; // Increment score for each like
    }
  
    return scores;
  };
  

  
module.exports = function ({authMiddleware}){
    const allMiddlewares = [authMiddleware];
     const withBlocks = [authMiddleware, attachBlockedProfiles];
     const withOptionalBlocks = [optionalAuth, attachBlockedProfiles];
     router.get("/", withOptionalBlocks, async (req, res) => {
  try {
    const skip = Math.max(0, parseInt(req.query.skip, 10) || 0);
    const take = Math.min(
      100,
      Math.max(1, parseInt(req.query.take, 10) || 20)
    );

    const validStatuses = [
      "draft",
      "fragment",
      "finished",
      "workshop",
    ];

    const status = req.query.status;

    if (status && !validStatuses.includes(status)) {
      return res.status(400).json({
        error: "Invalid story status.",
        validStatuses,
      });
    }

    const where = {
      isPrivate: false,

      ...(status ? { status } : {}),

      ...(req.blockedProfileIds?.length
        ? {
            authorId: {
              notIn: req.blockedProfileIds,
            },
          }
        : {}),
    };

    const totalCount = await prisma.story.count({
      where,
    });

    const stories = await prisma.story.findMany({
      where,
      orderBy: {
        updated: "desc",
      },
      skip,
      take,
      include: {
        hashtags: {
          include: {
            hashtag: true,
          },
        },
        author: true,
      },
    });

    res.json({
      stories,
      skip,
      take,
      totalCount,
      hasMore: skip + take < totalCount,
    });
  } catch (error) {
    console.log("GET /stories error:", error);

    res.status(500).json({
      error: "Internal server error",
    });
  }
});



    router.get("/collection/:id/public",async (req,res)=>{  
    try{
        const {id}=req.params
        let collection = await prisma.collection.findFirst(
                {where:{id:{
                    equals:id
                }}
            })

        if(!collection.isPrivate){
            let list = await prisma.storyToCollection.findMany({where:{
                AND:{
                    collectionId:{
                        equals:id
                    },
                }
        },include:{
            story:{include:{author:true}}
        }})

        res.json({list})
    }else{
        throw new Error("is Private")
    }
    }catch(error){
        res.json(error)
    }
    })
    router.get("/recommendations", withBlocks, async (req, res) => {
  try {
    let profile = req.user.profiles[0];
    if (!profile || !profile.id) {
      profile = await prisma.profile.findFirst({
        where: { userId: req.user.id },
      });
    }
    if (!profile || !profile.id) {
      return res.status(400).json({ error: "No profile found for user" });
    }

    const MIN_RECS = 10; // tune to taste

    let recommendations = await getRecommendations(profile.id);
    if (!recommendations) recommendations = [];

    if (recommendations.length < MIN_RECS) {
      const fallbackRecs = await recommendStories(profile.id);
      // merge + dedupe instead of replacing
      recommendations = [...new Set([...recommendations, ...(fallbackRecs || [])])];
    }

    let stories = await prisma.story.findMany({
      where: {
        id: { in: recommendations },
        authorId: { notIn: req.blockedProfileIds },
        OR: [
          { isPrivate: { equals: false } },
          { betaReaders: { some: { profileId: { equals: profile.id } } } },
        ],
      },
      include: { author: true },
    });

    if (stories.length === 0) {
      stories = await prisma.story.findMany({
        orderBy: { storyLikes: { _count: "desc" } },
        where: {
          isPrivate: false,
          authorId: { notIn: req.blockedProfileIds },
        },
        include: { author: true },
      });
    }

    res.json({ stories });
  } catch (error) {
    console.log(error);
    res.status(500).json({ error: error.message || "Failed to fetch recommendations" });
  }
});

const getRecommendations = async (profileId) => {
  const user = await prisma.profile.findUnique({
    where: { id: profileId },
    include: { likedStories: true },
  });

  const contentScores = await getContentBasedScores(user.likedStories);
  const collabScores = await getCollaborativeScores(profileId);

  // Hybrid score
  const hybridScores= {};
  for (let storyId in contentScores) {
    hybridScores[storyId] = 0.7 * contentScores[storyId] + 0.3 * (collabScores[storyId] || 0);
  }

  let scoredStories = Object.entries(hybridScores).map(([storyId, score]) => ({ storyId, score }));

  // --- 1️⃣ Shuffle top-N ---
  scoredStories = scoredStories.sort((a, b) => b.score - a.score);
  const topN = scoredStories.slice(0, 20); // top 20
  for (let i = topN.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [topN[i], topN[j]] = [topN[j], topN[i]];
  }

  // --- 2️⃣ Weighted random pick ---
  const weightedPick = (stories, n) => {
    const { storyId, score } = stories
    const picked = [];
    const copy = [...stories];
    while (picked.length < n && copy.length > 0) {
      const total = copy.reduce((sum, s) => sum + s.score, 0);
      let r = Math.random() * total;
      for (let i = 0; i < copy.length; i++) {
        r -= copy[i].score;
        if (r <= 0) {
          picked.push(copy[i].storyId);
          copy.splice(i, 1);
          break;
        }
      }
    }
    return picked;
  };

  let recommendations = weightedPick(topN, 10); // pick 10 stories

  // --- 3️⃣ Random exploration ---
  if (Math.random() < 0.2) { // 20% chance
    const randomStory = await prisma.story.findFirst({
      where: { isPrivate: false, id: { notIn: recommendations } },
      orderBy: { storyLikes: { _count: "desc" } },
    });
    if (randomStory) recommendations.push(randomStory.id);
  }

  return recommendations;
};
router.get("/profile/protected", authMiddleware, async (req, res) => {
  try {
    const profile = await prisma.profile.findFirst({
      where: {
        userId: req.user.id,
      },
      select: {
        id: true,
      },
    });

    if (!profile) {
      return res.status(404).json({
        message: "Profile not found",
      });
    }

    const parsedSkip = Number.parseInt(req.query.skip, 10);
    const parsedTake = Number.parseInt(req.query.take, 10);

    const skip =
      Number.isFinite(parsedSkip) && parsedSkip >= 0
        ? parsedSkip
        : 0;

    const take =
      Number.isFinite(parsedTake) && parsedTake > 0
        ? Math.min(parsedTake, 100)
        : 50;

    const { search = "", status, type } = req.query;

    const where = {
      authorId: profile.id,
    };

    if (status) {
      where.status = status;
    }

    if (type) {
      where.type = type;
    }

    const normalizedSearch =
      typeof search === "string" ? search.trim() : "";

    if (normalizedSearch) {
      where.OR = [
        {
          title: {
            contains: normalizedSearch,
            mode: "insensitive",
          },
        },
        {
          description: {
            contains: normalizedSearch,
            mode: "insensitive",
          },
        },
      ];
    }

    const [stories, totalCount] = await Promise.all([
      prisma.story.findMany({
        where,
        skip,
        take,
        orderBy: [
          { updated: "desc" },
          { id: "desc" },
        ],
      }),

      prisma.story.count({ where }),
    ]);

    return res.status(200).json({
      stories,
      skip,
      take,
      totalCount,
      hasMore: skip + take < totalCount,
    });
  } catch (error) {
    console.error("GET /profile/protected stories:", error);

    return res.status(500).json({
      error: "Failed to load stories.",
    });
  }
});




router.get(
  "/collection/:id/protected",
  authMiddleware,
  async (req, res) => {
    try {
      /*
       * Find the logged-in user's Profile.
       */
      const profile = await prisma.profile.findFirst({
        where: {
          userId: req.user.id,
        },
        select: {
          id: true,
        },
      });

      if (!profile) {
        return res.status(404).json({
          message: "Profile not found",
        });
      }

      /*
       * Find the collection only if this profile has a
       * ProfileToCollection relationship with it.
       *
       * Do NOT restrict the relationship by type here.
       *
       * This endpoint needs to work for:
       * - home
       * - archive
       * - events
       * - portfolio
       */
      const collection = await prisma.collection.findFirst({
        where: {
          id: req.params.id,

          favedBy: {
            some: {
              profileId: profile.id,
            },
          },
        },

        select: {
          id: true,
          title: true,
          purpose: true,
          isPrivate: true,
          type: true,

          storyIdList: {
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
                  status: true,
                  isPrivate: true,
                  googleCalendarId: true,
                  updated: true,
                  created: true,

                  author: {
                    select: {
                      id: true,
                      username: true,
                      profilePic: true,
                    },
                  },
                },
              },
            },
          },
        },
      });

      if (!collection) {
        return res.status(404).json({
          message: "Collection not found",
        });
      }

      /*
       * Convert the StoryToCollection relationships into
       * a simple Story array for frontend consumers.
       *
       * filter(Boolean) protects against a Story that may
       * have been deleted while its relationship remains.
       */
      const stories = collection.storyIdList
        .map((storyLink) => storyLink.story)
        .filter(Boolean);

      return res.status(200).json({
        collection: {
          id: collection.id,
          title: collection.title,
          purpose: collection.purpose,
          isPrivate: collection.isPrivate,
          type: collection.type,
        },

        /*
         * Full relationship data.
         */
        storyIdList: collection.storyIdList,

        /*
         * Convenient Story array for UI sections.
         */
        stories,

        /*
         * Keep this for backwards compatibility with
         * existing code that expects `list`.
         */
        list: collection.storyIdList,
      });
    } catch (error) {
      console.error(
        "GET /collection/:id/protected error:",
        error
      );

      return res.status(500).json({
        error: "Internal server error",
      });
    }
  }
);
    router.patch("/collection/:id/",authMiddleware,async (req,res)=>{
    
        let list = await prisma.storyToCollection.findMany({where:{
            collectionId:req.params.id
        },include:{
            story:{include:{author:true}}
        }})
    
        res.json({list})
    })
    router.get("/:storyId/comment/public",async (req,res)=>{
        let id = req.params.storyId

        try{
            
        let comments = await prisma.comment.findMany({where:{
             storyId:{
                 equals:id
             }
         },include:{profile:true}})
        
         
         res.json({comments})

        }catch(error){
            console.log(error)
            res.status(404).json({error})
        }
     })
    router.get("/:id/comment/protected",withBlocks,async (req,res)=>{
      try{
     
        let comments =await prisma.comment.findMany({where:{
            storyId:{
                equals:req.params.id
            }
        },include:{profile:true}})
    
        
        res.json({comments})
    }catch(error){
        console.log(error)
        res.status(404).json({error})
    }
    })
    
        router.get("/profile/:id/public", withOptionalBlocks, async (req, res) => {
      try {
        const skip = parseInt(req.query.skip) || 0;
        const take = parseInt(req.query.take) || 20;

        const profileId = req.params.id;

        const [stories, totalCount] = await Promise.all([
          prisma.story.findMany({
            where: {
              authorId: profileId,
              isPrivate: false,
              ...(req.blockedProfileIds?.length && req.blockedProfileIds.includes(profileId)
                ? { id: { in: [] } } // return no stories if viewer has blocked this profile
                : {}),
            },
            include: {
              author: true,
              comments: true,
            },
            orderBy: {
              updated: "desc",
            },
            skip,
            take,
          }),

          prisma.story.count({
            where: {
              authorId: profileId,
              isPrivate: false,
              ...(req.blockedProfileIds?.length && req.blockedProfileIds.includes(profileId)
                ? { id: { in: [] } } // keep count consistent with the query
                : {}),
            },
          }),
        ]);

        res.status(200).json({
          stories,
          totalCount,
          skip,
          take,
          hasMore: skip + take < totalCount,
        });
      } catch (error) {
        res.status(500).json({ error });
      }
    });

   

    router.get("/profile/:id/protected", withBlocks, async (req, res) => {
      try {
        const skip = parseInt(req.query.skip) || 0;
        const take = parseInt(req.query.take) || 20;

        const profileId = req.params.id;

        const [stories, totalCount] = await Promise.all([
          prisma.story.findMany({
            where: {
              authorId: profileId,
              ...(req.blockedProfileIds?.length && req.blockedProfileIds.includes(profileId)
                ? { id: { in: [] } } // return no stories if viewer has blocked this profile
                : {}),
            },
            include: {
              author: true,
              comments: true,
            },
            orderBy: {
              updated: "desc",
            },
            skip,
            take,
          }),

          prisma.story.count({
            where: {
              authorId: profileId,
              ...(req.blockedProfileIds?.length && req.blockedProfileIds.includes(profileId)
                ? { id: { in: [] } } // keep count consistent with the query
                : {}),
            },
          }),
        ]);

        res.status(200).json({
          stories,
          totalCount,
          skip,
          take,
          hasMore: skip + take < totalCount,
        });
      } catch (error) {
        res.status(500).json({ error });
      }
    });
    router.get("/:id/public", withOptionalBlocks, async (req, res) => {
  try {
    const storyId = req.params.id;
    const story = await prisma.story.findFirst({
      where: { id: storyId },
      include: {
        author: true,
        collections: {
          include: {
            collection: {
              select: {
                id: true,
                title: true,
                type: true,
                isPrivate: true,
                roles: {
                  select: {
                    profileId: true,
                  },
                },
              },
            },
          },
        },
        hashtags: {
          include: { hashtag: true },
        },
        comments: {
          include: { profile: true, parent: true },
        },
        betaReaders: {
          select: {
            profileId: true,
          },
        },
      },
    });

    if (!story) {
      return res.status(404).json({ error: "Story not found." });
    }

    if (story.isPrivate) {
      return res.status(403).json({ error: "Story not found." });
    }

    // If viewer has blocked the author, hide the story
    if (req.blockedProfileIds?.length && req.blockedProfileIds.includes(story.authorId)) {
      return res.status(404).json({ error: "Story not found." });
    }

    res.json({ story });
  } catch (err) {
    console.error("Error fetching public story:", err);
    return res.status(500).json({ error: "Internal server error." });
  }
});
router.post("/:id/request-access", authMiddleware, async (req, res) => {
  try {
    const profileId = req.user?.profiles?.[0]?.id;
    const storyId = req.params.id;

    if (!profileId) {
      return res.status(404).json({
        error: "Profile not found.",
      });
    }

    const story = await prisma.story.findFirst({
      where: { id:{equals: storyId} },
      select: {
        id: true,
        authorId: true,
        isPrivate: true,
      },
    });

    if (!story?.id) {
      return res.status(404).json({
        error: "Story not found.",
      });
    }

    if (!story.isPrivate) {
      return res.status(400).json({
        error: "This story is already publicly available.",
      });
    }

    if (story.authorId === profileId) {
      return res.status(400).json({
        error: "You already own this story.",
      });
    }

    const existing = await prisma.roleToStory.findUnique({
      where: {
        profileId_storyId: {
          profileId,
          storyId,
        },
      },
    });

    if (existing?.approved) {
      return res.status(200).json({
        request: existing,
        status: "approved",
        message: "You already have access.",
      });
    }

    if (existing) {
      return res.status(200).json({
        request: existing,
        status: "pending",
        message: "Your request is already pending.",
      });
    }

    const request = await prisma.roleToStory.create({
      data: {
        profileId,
        storyId,
        role: "reader",
        approved: false,
      },
      include: {
        profile: {
          select: {
            id: true,
            username: true,
            profilePic: true,
          },
        },
      },
    });

    return res.status(201).json({
      request,
      status: "pending",
      message: "Permission request sent.",
    });
  } catch (error) {
    console.error("POST /:id/request-access:", error);

    // Protect against duplicate requests arriving simultaneously.
    if (error.code === "P2002") {
      return res.status(409).json({
        error: "A permission request already exists.",
      });
    }

    return res.status(500).json({
      error: "Unable to submit permission request.",
    });
  }
});
router.get("/access-requests", authMiddleware, async (req, res) => {
  try {
    const profileId = req.user?.profiles?.[0]?.id;

    if (!profileId) {
      return res.status(404).json({
        error: "Profile not found.",
      });
    }

    const requests = await prisma.roleToStory.findMany({
      where: {
        approved: false,
        story: {
          authorId: profileId,
        },
      },
      include: {
        profile: {
          select: {
            id: true,
            username: true,
            profilePic: true,
          },
        },
        story: {
          select: {
            id: true,
            title: true,
            description: true,
            isPrivate: true,
          },
        },
      },
      orderBy: {
        created: "desc",
      },
    });

    return res.json({ requests });
  } catch (error) {
    console.error("GET /access-requests:", error);

    return res.status(500).json({
      error: "Unable to load permission requests.",
    });
  }
});
router.get("/:id/access-request", authMiddleware, async (req, res) => {
  try {
    const profileId = req.user?.profiles?.[0]?.id;

    if (!profileId) {
      return res.status(404).json({
        error: "Profile not found.",
      });
    }

    const request = await prisma.roleToStory.findUnique({
      where: {
        profileId_storyId: {
          profileId,
          storyId: req.params.id,
        },
      },
      select: {
        id: true,
        role: true,
        approved: true,
        created: true,
      },
    });

    return res.json({
      status: !request
        ? "none"
        : request.approved
        ? "approved"
        : "pending",
      request,
    });
  } catch (error) {
    console.error("GET story access request:", error);

    return res.status(500).json({
      error: "Unable to retrieve permission status.",
    });
  }
});
router.patch(
  "/:id/access-requests/:profileId",
  authMiddleware,
  async (req, res) => {
    try {
      const ownerId = req.user?.profiles?.[0]?.id;
      const { id: storyId, profileId } = req.params;
      const { approved } = req.body;

      if (!ownerId) {
        return res.status(404).json({
          error: "Profile not found.",
        });
      }

      if (typeof approved !== "boolean") {
        return res.status(400).json({
          error: "A valid approval status is required.",
        });
      }

      const story = await prisma.story.findFirst({
        where: {
          id: storyId,
          authorId: ownerId,
        },
        select: {
          id: true,
        },
      });

      if (!story) {
        return res.status(404).json({
          error: "Story not found or permission denied.",
        });
      }

      const existing = await prisma.roleToStory.findUnique({
        where: {
          profileId_storyId: {
            profileId,
            storyId,
          },
        },
      });

      if (!existing || existing.approved) {
        return res.status(404).json({
          error: "Pending request not found.",
        });
      }

      if (!approved) {
        await prisma.roleToStory.delete({
          where: {
            profileId_storyId: {
              profileId,
              storyId,
            },
          },
        });

        return res.json({
          status: "rejected",
          message: "Permission request rejected.",
        });
      }

      const request = await prisma.roleToStory.update({
        where: {
          profileId_storyId: {
            profileId,
            storyId,
          },
        },
        data: {
          approved: true,
          updated: new Date(),
        },
      });

      return res.json({
        request,
        status: "approved",
        message: "Story access granted.",
      });
    } catch (error) {
      console.error("PATCH story access request:", error);

      return res.status(500).json({
        error: "Unable to update permission request.",
      });
    }
  }
);
router.get("/:id/protected", withBlocks, async (req, res) => {
  try {
    const userId = req.user?.profiles?.[0]?.id;
    const storyId = req.params.id;

    const story = await prisma.story.findFirstOrThrow({
      where: { id: storyId },
      include: {
        author: {
          select: { id: true, username: true, profilePic: true },
        },
        hashtags: {
          include: {
            hashtag: {
              
              select: { id: true, name: true },
            },
          },
        },
        betaReaders: {
          include: { profile: true },
        },
       
      },
    });

    

    if (story.authorId === userId) return res.json({ story });
    if (!story.isPrivate) return res.json({ story });

const isBetaReader = story.betaReaders.some(
  (br) =>
    br.profileId === userId &&
    br.approved === true
);
    if (isBetaReader) return res.json({ story });
    return res.status(403).json({ error: "Access denied: private story." });
  } catch (err) {
    console.error(err)
    if (err.code === "P2025") {
      return res.status(404).json({ error: "Story not found." });
    }
    console.error("Error fetching protected story:", err);
    return res.status(500).json({ error: "Internal server error." });
  }
});



router.put("/:id", ...allMiddlewares, async (req, res) => {
  try {
    const storyId = req.params.id;
    const profileId = req.user?.profiles?.[0]?.id;
    const now = new Date();

    if (!profileId) {
      return res.status(401).json({
        message: "Authenticated profile required.",
      });
    }

    const body = req.body;

    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body)
    ) {
      return res.status(400).json({
        message: "Invalid story update.",
      });
    }

    const contentFields = [
      "title",
      "data",
      "description",
      "commentable",
      "type",
      "status",
      "needsFeedback",
    ];

    const hasContentChanges = contentFields.some(
      (field) => body[field] !== undefined
    );

    const hasVisibilityChange = body.isPrivate !== undefined;

    if (!hasContentChanges && !hasVisibilityChange) {
      return res.status(400).json({
        message: "No changes supplied.",
      });
    }

    if (
      hasVisibilityChange &&
      typeof body.isPrivate !== "boolean"
    ) {
      return res.status(400).json({
        message: "isPrivate must be a boolean.",
      });
    }

    if (
      body.status !== undefined &&
      typeof body.status !== "string"
    ) {
      return res.status(400).json({
        message: "Invalid story status.",
      });
    }

    if (body.status === "published") {
      return res.status(400).json({
        message: "Published status is managed automatically.",
      });
    }

    // Read only the fields needed for ownership and lifecycle.
    const existingStory = await prisma.story.findUnique({
      where: { id: storyId },
      select: {
        id: true,
        authorId: true,
        status: true,
        isPrivate: true,
        finishedAt: true,
        feedbackRequestedAt: true,
      },
    });

    if (!existingStory) {
      return res.status(404).json({
        message: "Story not found.",
      });
    }

    if (existingStory.authorId !== profileId) {
      return res.status(403).json({
        code: "AUTHOR_EDIT_ONLY",
        message: "Only the author can edit this work.",
      });
    }

    // Published content remains locked.
    if (
      isPublishedAndLocked(existingStory, now) &&
      hasContentChanges
    ) {
      if (existingStory.status === "finished") {
        await prisma.story.updateMany({
          where: {
            id: storyId,
            authorId: profileId,
            status: "finished",
            finishedAt: {
              lte: new Date(now.getTime() - TWENTY_DAYS),
            },
          },
          data: {
            status: "published",
            version: { increment: 1 },
            updated: now,
          },
        });
      }

      return res.status(403).json({
        code: "STORY_PUBLISHED",
        message: "This work has been published and can no longer be edited.",
      });
    }

    const lifecycle = getStoryLifecycle(
      existingStory,
      body,
      now
    );

    const updateData = {
      ...getStoryLifecycleData(lifecycle, existingStory),
    };

    // Only supplied content fields are updated.
    for (const field of [
      "title",
      "data",
      "description",
      "commentable",
      "type",
    ]) {
      if (body[field] !== undefined) {
        updateData[field] = body[field];
      }
    }

    const visibilityChanged =
      lifecycle.nextIsPrivate !== existingStory.isPrivate;

    if (hasContentChanges) {
      updateData.version = { increment: 1 };
    }

    if (visibilityChanged) {
      updateData.visibilityVersion = { increment: 1 };
    }

    // One database update returns the updated story.
    // No version comparison or second story lookup.
    const story = await prisma.story.update({
      where: {
        id: storyId,
      },
      data: updateData,
      include: {
        author: true,
        comments: true,
      },
    });
    // Do not make the response wait for Algolia.
    const algoliaTask = story.isPrivate
      ? client.deleteObject({
          indexName: indexNames.story,
          objectID: story.id,
        })
      : client.partialUpdateObject({
          indexName: indexNames.story,
          objectID: story.id,
          attributesToUpdate: {
            title: story.title,
          },
        });

    void Promise.resolve(algoliaTask).catch((error) => {
      console.error("[story-update] Algolia error:", error);
    });

    // Broadcast after the database update.
    req.app.get("io")
      ?.to(`story:${story.id}`)
      .emit("story:updated", {
        storyId: story.id,
        updated: story.updated,
        version: story.version,
        visibilityVersion: story.visibilityVersion,
      });

    return res.status(200).json({ story });

  } catch (error) {
    // A story deleted between the initial read and update.
    if (error.code === "P2025") {
      return res.status(404).json({
        message: "Story not found.",
      });
    }

    console.error("[story-update]", error);

    return res.status(500).json({
      message: "Unable to update story.",
    });
  }
});

// router.put("/:id", ...allMiddlewares, async (req, res) => {
//   try {
//     const storyId = req.params.id;
//     const profileId = req.user?.profiles?.[0]?.id;
//     const now = new Date();

//     if (!profileId) {
//       return res.status(401).json({
//         message: "Authenticated profile required.",
//       });
//     }

//     if (
//       !req.body ||
//       typeof req.body !== "object" ||
//       Array.isArray(req.body)
//     ) {
//       return res.status(400).json({
//         message: "Invalid story update.",
//       });
//     }

//     // Fields that constitute an edit.
//     // These are locked after publication.
//     const editingFields = [
//       "title",
//       "data",
//       "description",
//       "commentable",
//       "type",
//       "status",
//       "needsFeedback",
//     ];

//     // Fields that can change independently.
//     const visibilityFields = ["isPrivate"];

//     const hasEditingChanges = editingFields.some(
//       (field) => req.body[field] !== undefined
//     );

//     const hasVisibilityChanges = visibilityFields.some(
//       (field) => req.body[field] !== undefined
//     );

//     if (!hasEditingChanges && !hasVisibilityChanges) {
//       return res.status(400).json({
//         message: "No changes supplied.",
//       });
//     }

//     if (
//       req.body.isPrivate !== undefined &&
//       typeof req.body.isPrivate !== "boolean"
//     ) {
//       return res.status(400).json({
//         message: "isPrivate must be a boolean.",
//       });
//     }

//     if (
//       req.body.status !== undefined &&
//       typeof req.body.status !== "string"
//     ) {
//       return res.status(400).json({
//         message: "Invalid story status.",
//       });
//     }

//     if (req.body.status === "published") {
//       return res.status(400).json({
//         message: "Published status is managed automatically.",
//       });
//     }

//     const existingStory = await prisma.story.findUnique({
//       where: { id: storyId },
//       select: {
//         id: true,
//         authorId: true,
//         title: true,
//         data: true,
//         description: true,
//         commentable: true,
//         type: true,
//         status: true,
//         isPrivate: true,
//         finishedAt: true,
//         feedbackRequestedAt: true,
//         lastPublicUpdatedAt: true,
//         publicNotificationSentAt: true,
//         version: true,
//         visibilityVersion: true,
//       },
//     });

//     if (!existingStory) {
//       return res.status(404).json({
//         message: "Story not found.",
//       });
//     }

//     // Only the author can edit.
//     if (existingStory.authorId !== profileId) {
//       return res.status(403).json({
//         code: "AUTHOR_EDIT_ONLY",
//         message: "Only the author can edit this work.",
//       });
//     }

//     // Published content cannot be edited.
//     // Visibility-only changes remain permitted.
//     if (
//       isPublishedAndLocked(existingStory, now) &&
//       hasEditingChanges
//     ) {
//       // Automatically transition overdue finished stories.
//       if (existingStory.status === "finished") {
//         await prisma.story.updateMany({
//           where: {
//             id: storyId,
//             authorId: profileId,
//             status: "finished",
//             finishedAt: {
//               lte: new Date(now.getTime() - TWENTY_DAYS),
//             },
//           },
//           data: {
//             status: "published",
//             version: { increment: 1 },
//             updated: now,
//           },
//         });
//       }

//       return res.status(403).json({
//         code: "STORY_PUBLISHED",
//         message: "This work has been published and can no longer be edited.",
//       });
//     }

//     // Calculate lifecycle changes.
//     const lifecycle = getStoryLifecycle(
//       existingStory,
//       req.body,
//       now
//     );

//     const updateData = {
//       ...getStoryLifecycleData(lifecycle, existingStory),
//     };

//     // Apply only explicitly supplied content fields.
//     for (const field of [
//       "title",
//       "data",
//       "description",
//       "commentable",
//       "type",
//     ]) {
//       if (req.body[field] !== undefined) {
//         updateData[field] = req.body[field];
//       }
//     }

//     const visibilityChanged =
//       lifecycle.nextIsPrivate !== existingStory.isPrivate;

//     // Increment counters atomically.
//     if (hasEditingChanges) {
//       updateData.version = { increment: 1 };
//     }

//     if (visibilityChanged) {
//       updateData.visibilityVersion = { increment: 1 };
//     }

//     // Owner-authoritative update:
//     // No version comparison. The author can overwrite
//     // their own unpublished content.
//     //
//     // Keep the status condition to protect against
//     // simultaneous publishing-state transitions.
//     const saved = await prisma.story.updateMany({
//       where: {
//         id: storyId,
//         authorId: profileId,
//         status: existingStory.status,
//       },
//       data: updateData,
//     });

//     if (!saved.count) {
//       return res.status(409).json({
//         code: "STORY_STATE_CHANGED",
//         message: "The story's publishing state changed. Please retry.",
//       });
//     }

//     const story = await prisma.story.findUnique({
//       where: { id: storyId },
//       include: {
//         author: true,
//         comments: true,
//       },
//     });

//     if (!story) {
//       return res.status(404).json({
//         message: "Story not found after update.",
//       });
//     }

//     // Keep Algolia synchronized with visibility.
//     try {
//       if (story.isPrivate) {
//         await client.deleteObject({
//           indexName: indexNames.story,
//           objectID: story.id,
//         });
//       } else {
//         await client.partialUpdateObject({
//           indexName: indexNames.story,
//           objectID: story.id,
//           attributesToUpdate: {
//             title: story.title,
//           },
//         });
//       }
//     } catch (error) {
//       console.error("[story-update] Algolia error:", error);
//     }

//     // Broadcast after a successful database update.
//     req.app.get("io")
//       ?.to(`story:${story.id}`)
//       .emit("story:updated", {
//         storyId: story.id,
//         updated: story.updated,
//         version: story.version,
//         visibilityVersion: story.visibilityVersion,
//       });

//     return res.status(200).json({ story });

//   } catch (error) {
//     console.error("put/:id story", error);

//     return res.status(500).json({
//       message: "Unable to update story.",
//     });
//   }
// });





    async function deleteCommentsRf(comment){
        let comments =await  prisma.comment.findMany({where:{
              parentId:{equals:comment.id}
          }})
          
          comments.map(com=>deleteCommentsRf(com))
          await prisma.hashtagComment.deleteMany({where:{commentId:{
            equals:comment.id
          }}})
          await prisma.comment.deleteMany({where:{parentId:{equals:comment.id}}})
          return prisma.comment.delete({where:{id:comment.id}})
        }
    router.delete("/:id",authMiddleware,async (req,res)=>{
        try{
            let story = await prisma.story.findFirstOrThrow({where:{id:{equals:req.params.id}}})
                await prisma.storyToCollection.deleteMany({where:{
                    storyId:{equals:story.id}
                }}) 
                let comments =  await prisma.comment.findMany({where:{storyId:{
                    equals:story.id
                }}})
                let promises =comments.map( com=>{
            return deleteCommentsRf(com)
                    
                    })

await Promise.all(promises)

              
               
                await prisma.roleToStory.deleteMany({where:{
                    storyId:{
                        equals:story.id
                    }
                }})
                await prisma.hashtagStory.deleteMany({where:{
                    storyId:{
                        equals:req.params.id
                    }
                }})
                await prisma.story.delete({  where: {
                    id:req.params.id
                  },
                })
             
await client.deleteObject({
      indexName:indexNames.story,
      objectID:story.id
    })
                res.status(202).json({story,message:"Deleted Successesfully"})
      
        }catch(error){
     console.log({error})
            res.json({error})
        }

    })
     router.post("/photo", authMiddleware, async (req, res) => {
  let createdStoryId = null;

  try {
    const profileId = req.user?.profiles?.[0]?.id;

    if (!profileId) {
      return res.status(401).json({
        message: "Authenticated profile not found.",
      });
    }

    const doc = req.body || {};

    const {
      isPrivate,
      data,
      title,
      isSaved,
      needsFeedback,
      description,
      commentable,
      type,
    } = doc;

    // If Story data contains a Plumbum Photo URL, validate ownership
    // and purpose before creating the Story.
    const photoId = extractPhotoId(data);

    let photo = null;

    if (photoId) {
      photo = await prisma.photo.findUnique({
        where: { id: photoId },
      });

      if (!photo) {
        return res.status(404).json({
          message: "The uploaded Story photo could not be found.",
        });
      }

      if (
        photo.profileId !== profileId ||
        photo.purpose !== "story" ||
        photo.storyId
      ) {
        return res.status(403).json({
          message: "This photo cannot be associated with this Story.",
        });
      }
    }

    const moderation = checkContent(
      `${title ?? ""} ${description ?? ""}`
    );

    if (moderation.flagged) {
      return res.status(400).json({
        error: new Error("Content violates community guidelines"),
      });
    }

    const status = needsFeedback
      ? isSaved
        ? "workshop"
        : "draft"
      : "fragment";

    const story = await prisma.story.create({
      data: {
        title: title ?? "",
        data: data ?? "",
        status,
        author: {
          connect: { id: profileId },
        },
        description: description ?? "",
        isPrivate: isPrivate ?? true,
        commentable,
        type,
      },
    });

    createdStoryId = story.id;

    // Associate the uploaded Photo with the newly created Story.
    // The ownership and purpose conditions are repeated here to
    // prevent association if the Photo changed after validation.
    if (photo) {
      const association = await prisma.photo.updateMany({
        where: {
          id: photo.id,
          profileId,
          purpose: "story",
          storyId: null,
        },
        data: {
          storyId: story.id,
        },
      });

      if (association.count !== 1) {
        // No transaction is available here, so remove the Story
        // if its Photo could not be associated.
        await prisma.story.delete({
          where: { id: story.id },
        });

        createdStoryId = null;

        return res.status(409).json({
          message: "The Story photo could not be associated. Please try again.",
        });
      }
    }

    // Preserve the existing indexing behavior.
    if (story.isPrivate) {
      client.saveObject({
        indexName: indexNames.story,
        body: {
          objectID: story.id,
          title: story.id,
          type: story.type,
        },
      });
    }

    return res.status(201).json({ story });
  } catch (error) {
    console.error("[createStory]", error);

    // If an error occurs after Story creation but before the
    // association finishes, avoid leaving an incomplete Story.
    if (createdStoryId) {
      try {
        await prisma.story.delete({
          where: { id: createdStoryId },
        });
      } catch (cleanupError) {
        console.error(
          "[createStory] Story cleanup failed:",
          cleanupError
        );
      }
    }

    return res.status(500).json({
      message: "Unable to create Story.",
    });
  }
});
    router.post("/",...allMiddlewares,async (req,res)=>{
    try{
    
       const authorId = req.user.profiles[0].id
        const doc = req.body
   const {isPrivate,
    data,
    title,
    isSaved,
    needsFeedback,
    status,
    description,
    commentable,
    profile,
    profileId,
    type}=doc
        // const {title,data,isPrivate,authorId,commentable,type}= doc
          const moderation = checkContent(`${title ?? ""} ${description ?? ""}`);
    if (moderation.flagged) {
        return res.status(400).json({ error: new Error("Content violates community guidelines") });
    }
        const story = await prisma.story.create({data:{
            title:title??"",
            data:data,
            status:needsFeedback?isSaved?"workshop":"draft":"fragment",
          author:{
            connect:{
              id:authorId
            }
          },
            description:description??"",
            isPrivate:isPrivate,
            author:{
                connect:{
                    id:authorId
                }
            },
            commentable:commentable,
            type:type
        }})
// const index = client.initIndex(indexNames.story);
story.isPrivate && client.saveObject({indexName:indexNames.story,body:{
  objectID:story.id,
  title:story.id,
  type:story.type
}})
        res.status(201).json({story})
      
    }catch(error){
        console.log({error})
        res.json({error})
    }
    })

function hashSeed(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function mulberry32(seed) {
  return function () {
    let t = (seed += 0x6D2B79F5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seededShuffle(array, seed) {
  const arr = [...array];
  const rand = mulberry32(seed);
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

router.get("/prompts/recommended", authMiddleware, async (req, res) => {
  try {
    const profileId = req.user.profiles[0].id;
    const take = parseInt(req.query.take) || 6;
    const slotId = req.query.slotId || "morning";

    const history = await prisma.userStoryHistory.findMany({
      where: { profileId },
      select: { storyId: true },
      take: 100,
    });
    const seenIds = new Set(history.map((h) => h.storyId));

    const likes = await prisma.userStoryLike.findMany({
      where: { profileId },
      select: { storyId: true },
      take: 50,
    });

    const likedHashtags = likes.length
      ? await prisma.hashtagStory.findMany({
          where: { storyId: { in: likes.map((l) => l.storyId) } },
          select: { hashtagId: true },
        })
      : [];

    const followedHashtags = await prisma.hashtagFollower.findMany({
      where: { followerId: profileId },
      select: { hashtagId: true },
    });

    const signalIds = new Set([
      ...likedHashtags.map((h) => h.hashtagId),
      ...followedHashtags.map((h) => h.hashtagId),
    ]);

    const promptHashtags = await prisma.hashtag.findMany({
      where: {
        name: {
          contains: "prompt",
          mode: "insensitive",
        },
      },
      select: { id: true },
    });

    if (!promptHashtags.length) return res.json({ prompts: [] });

    const promptHashtagIds = promptHashtags.map((h) => h.id);

    const candidates = await prisma.story.findMany({
      where: {
        isPrivate: false,
        hashtags: { some: { hashtagId: { in: promptHashtagIds } } },
      },
      include: {
        hashtags: { include: { hashtag: true } },
        author: true,
        storyLikes: { select: { id: true } },
      },
      orderBy: { updated: "desc" },
      take: 40,
    });

    const now = Date.now();
    const ranked = candidates
      .map((story) => {
        const overlap = story.hashtags.filter((h) => signalIds.has(h.hashtagId)).length;
        const likeCount = story.storyLikes.length;
        const ageMs = now - new Date(story.updated).getTime();
        const recency = Math.max(0, 1 - ageMs / (1000 * 60 * 60 * 24 * 30));
        const unseenBonus = seenIds.has(story.id) ? 0 : 1.0;

        return {
          ...story,
          _score: overlap * 2 + likeCount * 0.5 + recency * 1.5 + unseenBonus,
        };
      })
      .sort((a, b) => b._score - a._score);

    const stablePrompt = await getTodaysPrompt(slotId);
    const prompts = [];
    const usedIds = new Set();

    if (stablePrompt?.id) {
      const stableStory =
        ranked.find((s) => s.id === stablePrompt.id) ||
        (await prisma.story.findUnique({
          where: { id: stablePrompt.id },
          include: {
            hashtags: { include: { hashtag: true } },
            author: true,
            storyLikes: { select: { id: true } },
          },
        }));

      if (stableStory) {
        prompts.push(stableStory);
        usedIds.add(stableStory.id);
      }
    }

    const remaining = ranked.filter((s) => !usedIds.has(s.id));
    const seed = hashSeed(`${profileId}:${slotId}:${new Date().toISOString().slice(0, 10)}`);
    const seeded = seededShuffle(remaining, seed);

    const slotsLeft = take - prompts.length;

    if (slotsLeft > 1) {
      prompts.push(...seeded.slice(0, slotsLeft - 1));
    }

    const usedAfterSeed = new Set(prompts.map((p) => p.id));
    const lastPool = remaining.filter((s) => !usedAfterSeed.has(s.id));

    if (prompts.length < take && lastPool.length) {
      const lastPick = lastPool[Math.floor(Math.random() * lastPool.length)];
      prompts.push(lastPick);
    }

    res.json({ prompts: prompts.slice(0, take) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to load prompt recommendations" });
  }
})


router.get("/events/:days",async(req,res)=>{
        try{
       let days = req.params.days
console.log("fetching events for days:", days)
      let events = await fetchEvents(days)
      res.json({events})
        }catch(err){
            res.json({err})
        }
    })

    return router

}
const getProfileCollections = async ({
  profileId,
  type,
  skip = 0,
  take = 50,
}) => {
  return prisma.profileToCollection.findMany({
    where: {
      profileId,
      ...(type ? { type } : {}),
    },

    orderBy: {
      created: "desc",
    },

    skip,
    take,

    select: {
      id: true,
      type: true,
      created: true,

      collection: {
        select: {
          id: true,
          title: true,
          purpose: true,
          isPrivate: true,
          type: true,

          storyIdList: {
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
                  status: true,
                  isPrivate: true,
                  updated: true,
                  created: true,
                  author: {
                    select: {
                      id: true,
                      username: true,
                      profilePic: true,
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  });
};
         

const THREE_HOURS = 3 * 60 * 60 * 1000;
const TWENTY_DAYS = 20 * 24 * 60 * 60 * 1000;

function getStoryLifecycle(existingStory, body, now = new Date()) {
  const isEditing = [
    "title",
    "data",
    "description",
    "commentable",
    "type",
    "status",
    "needsFeedback",
  ].some((key) => body[key] !== undefined);

  const nextStatus =
    body.status ??
    (body.needsFeedback !== undefined
      ? body.needsFeedback
        ? "workshop"
        : "fragment"
      : existingStory.status);

  // Editing public content automatically makes it private.
  // Visibility-only changes remain independent.
  const nextIsPrivate = isEditing
    ? (existingStory.isPrivate ? (body.isPrivate ?? true) : true)
    : (body.isPrivate ?? existingStory.isPrivate);

  const becamePublic =
    existingStory.isPrivate && !nextIsPrivate;

  const enteredFinished =
    nextStatus === "finished" &&
    existingStory.status !== "finished";

  const leftFinished =
    nextStatus !== "finished" &&
    existingStory.status === "finished";

  return {
    nextStatus,
    nextIsPrivate,
    becamePublic,
    enteredFinished,
    leftFinished,
    isEditing,
    now,
  };
}

function getStoryLifecycleData(lifecycle, existingStory) {
  const {
    nextStatus,
    nextIsPrivate,
    becamePublic,
    enteredFinished,
    leftFinished,
    now,
  } = lifecycle;

  return {
    status: nextStatus,
    isPrivate: nextIsPrivate,

    ...(becamePublic && {
      lastPublicUpdatedAt: now,
    }),

    ...(enteredFinished && {
      finishedAt: now,
    }),

    ...(leftFinished && {
      finishedAt: null,
    }),

    feedbackRequestedAt:
      nextStatus === "workshop"
        ? existingStory.feedbackRequestedAt ?? now
        : null,

    updated: now,
  };
}

function isPublishedAndLocked(story, now = new Date()) {
  if (story.status === "published") return true;

  return (
    story.status === "finished" &&
    story.finishedAt &&
    now >= new Date(
      story.finishedAt.getTime() + TWENTY_DAYS
    )
  );
}
