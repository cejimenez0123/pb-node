const express = require('express');
const prisma = require("../db");
const { createLocation } = require('../utils/locationUtil');
const indexNames = require('../utils/indexNames');
const client = require('../utils/algoliaClient');
const attachBlockedProfiles = require('../middleware/attechBlockedProfiles');
const optionalAuth = require('../middleware/optionalAuth');
const router = express.Router()
const RECENCY_WEIGHT = 0.8;
const APPROVAL_WEIGHT = 0.2;

function getApprovalScore(story) {
  return story.approvalCount ?? story.approvals?.length ?? story._count?.approvals ?? 0;
}

function mergeScoredStories(items) {
  const seen = new Set();
  const unique = [];

  for (const item of items) {
    if (!item?.id || seen.has(item.id)) continue;
    seen.add(item.id);
    unique.push(item);
  }

  if (!unique.length) return [];

  const times = unique.map((i) => new Date(i.updated ?? i.created ?? 0).getTime());
  const min = Math.min(...times);
  const max = Math.max(...times);
  const range = max - min || 1;

  const maxApproval = Math.max(...unique.map(getApprovalScore), 1);

  return unique
    .map((story) => {
      const t = new Date(story.updated ?? story.created ?? 0).getTime();
      const recency = (t - min) / range;
      const approval = getApprovalScore(story) / maxApproval;

      return {
        ...story,
        _score: RECENCY_WEIGHT * recency + APPROVAL_WEIGHT * approval,
      };
    })
    .sort((a, b) => b._score - a._score);
}
 const getProfileRoomRecommendations = async (
  profileId,
  requestedLimit = 12
) => {
  const limit = Math.min(
    Math.max(Number.parseInt(requestedLimit, 10) || 12, 1),
    30
  );

  // --------------------------------------------------
  // 1. Find Rooms the profile owns or has joined
  // --------------------------------------------------

  const [ownedRooms, memberships] = await Promise.all([
    prisma.collection.findMany({
      where: { profileId },
      select: { id: true },
    }),

    prisma.roleToCollection.findMany({
      where: {
        profileId,
        approved: true,
        role: { not: "owner" },
        collectionId: { not: null },
      },
      select: { collectionId: true },
    }),
  ]);

  const existingRoomIds = new Set([
    ...ownedRooms.map((room) => room.id),
    ...memberships
      .map((membership) => membership.collectionId)
      .filter(Boolean),
  ]);

  // --------------------------------------------------
  // 2. Load the profile's interest signals
  // --------------------------------------------------

  const sourceRoomIds = [...existingRoomIds];

  const sourceRooms = sourceRoomIds.length
    ? await prisma.collection.findMany({
        where: {
          id: { in: sourceRoomIds },
        },
        select: {
          hashtags: {
            select: {
              hashtagId: true,
            },
          },
          storyIdList: {
            where: {
              story: {
                isPrivate: false,
              },
            },
            select: {
              story: {
                select: {
                  hashtags: {
                    select: {
                      hashtagId: true,
                    },
                  },
                },
              },
            },
          },
        },
      })
    : [];

  // Count repeated interests rather than treating every
  // hashtag as equally important.
  const profileTagCounts = new Map();

  const addTag = (tagId) => {
    if (!tagId) return;

    profileTagCounts.set(
      tagId,
      (profileTagCounts.get(tagId) || 0) + 1
    );
  };

  for (const room of sourceRooms) {
    for (const relation of room.hashtags || []) {
      addTag(relation.hashtagId);
    }

    for (const relation of room.storyIdList || []) {
      for (const tag of relation.story?.hashtags || []) {
        addTag(tag.hashtagId);
      }
    }
  }

  // --------------------------------------------------
  // 3. Load eligible public Rooms
  // --------------------------------------------------

  const candidates = await prisma.collection.findMany({
    where: {
      isPrivate: false,
      isWorkshop: false,
    },
    select: {
      id: true,
      title: true,
      updated: true,
      created: true,
      hashtags: {
        select: {
          hashtagId: true,
        },
      },
      storyIdList: {
        where: {
          story: {
            isPrivate: false,
          },
        },
        select: {
          story: {
            select: {
              hashtags: {
                select: {
                  hashtagId: true,
                },
              },
            },
          },
        },
      },
      roles: {
        where: {
          approved: true,
        },
        select: {
          profileId: true,
        },
      },
    },
  });

  const eligibleCandidates = candidates.filter(
    (room) => !existingRoomIds.has(room.id)
  );

  if (!eligibleCandidates.length) {
    return [];
  }

  // --------------------------------------------------
  // 4. Calculate comparable scores
  // --------------------------------------------------

  const now = Date.now();

  const recencyFor = (room) => {
    const timestamp = new Date(
      room.updated || room.created || 0
    ).getTime();

    if (!Number.isFinite(timestamp) || timestamp <= 0) {
      return 0;
    }

    // Gradual decay over approximately 90 days.
    const ageInDays = Math.max(
      0,
      (now - timestamp) / (1000 * 60 * 60 * 24)
    );

    return Math.exp(-ageInDays / 90);
  };

  const scored = eligibleCandidates.map((room) => {
    const candidateTagIds = new Set();

    for (const relation of room.hashtags || []) {
      if (relation.hashtagId) {
        candidateTagIds.add(relation.hashtagId);
      }
    }

    for (const relation of room.storyIdList || []) {
      for (const tag of relation.story?.hashtags || []) {
        if (tag.hashtagId) {
          candidateTagIds.add(tag.hashtagId);
        }
      }
    }

    let interestScore = 0;

    for (const tagId of candidateTagIds) {
      const frequency = profileTagCounts.get(tagId) || 0;

      if (frequency > 0) {
        interestScore += Math.log1p(frequency);
      }
    }

    // Log scaling prevents larger Rooms from dominating
    // the ranking simply because they have more content.
    const memberCount = new Set(
      (room.roles || [])
        .map((role) => role.profileId)
        .filter(Boolean)
    ).size;

    const storyCount = (room.storyIdList || []).length;

    const activityScore =
      Math.log1p(memberCount) +
      Math.log1p(storyCount);

    return {
      id: room.id,
      score:
        interestScore * 3 +
        activityScore * 0.25 +
        recencyFor(room) * 0.5,
      interestScore,
      activityScore,
      recencyScore: recencyFor(room),
    };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }

    return a.id.localeCompare(b.id);
  });

  // --------------------------------------------------
  // 5. Personalize first, then fill from the broader pool
  // --------------------------------------------------

  const personalized = scored.filter(
    (room) => room.interestScore > 0
  );

  const fallback = scored.filter(
    (room) => room.interestScore === 0
  );

  const rankedIds = [
    ...personalized,
    ...fallback,
  ]
    .slice(0, limit)
    .map((room) => room.id);

  return rankedIds;
};
module.exports = function (authMiddleware){
    const withBlocks = [authMiddleware, attachBlockedProfiles];
        const getCollectionContentBasedScores = async (colId) => {
            const scores = {};

           let col = await prisma.collection.findFirst({where:{
                id:{
                    equals:colId
                }
            },include:{
                storyIdList:{
                    include:{
                        story:{
                            
                            include:{
                              
                                storyLikes:true,
                                collections:{
                                    include:{
                                        collection:{
                                            include:{
                                                storyIdList:{
                                                    where:{
                                                        story:{
                                                            
                                                            isPrivate:{
                                                                equals:false
                                                            }
                                                        }
        
                                                    },
                                                    include:{
                                                    
                                                        story:{
                                                            include:{
                                                                hashtags:{
                                                                    include:{
                                                                        hashtag:true
                                                                    }
                                                                }
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                },
                hashtags:{
                    include:{
                        collection:{
                            include:{
                                storyIdList:{
                                    include:{
                                        story:true
                                    }
                                }
                            }
                        },
                        hashtag:{
                            include:{
                                collections:{

                                    include:{
                                        hashtag:true,
                                        collection:{
                                            include:{
                                                hashtags:{
                                                    include:{
                                                        hashtag:true
                                                    }
                                                },
                                                storyIdList:{
                                                    
                                                    where:{
                                                        
                                                        story:{
                                                            
                                                            isPrivate:{
                                                                equals:false
                                                            }
                                                        }
        
                                                    },
                                                    include:{
                                                    
                                                        story:{
                                                            include:{
                                                                storyLikes:true,
                                                                hashtags:{
                                                                    include:{
                                                                        hashtag:true
                                                                    }
                                                                }
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        
                    }
                    
                }
            }})
        if(col.hashtags.length>0){  
         
          for(const {collection } of col.hashtags){
            for (const sTc of collection.storyIdList){
              
              const stor = sTc.story
              const colHs = col.hashtags
          
              const likedStoryHashtags = col.hashtags.map(tag=>tag.hashtagId)
        
        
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
                  id: { not: stor.id }, // Exclude the liked story itself
                },include:{
                    hashtags:{
                        include:{
                            hashtag:true
                        }
                    }
                }
              })
    
              for (const story of similarStories) {
                if (!scores[story.id]){
                    scores[story.id] = 0;
                } else{
          
                // Score is based on the number of matching hashtags
                const matchingTags = story.hashtags.filter((tag) =>
                  likedStoryHashtags.includes(tag.name)
                ).length;
                scores[story.id] += matchingTags;
              }}
            
            }
        
        }
        }else{
    
               const sTcs = col.storyIdList.map(stc=>stc.story)
              for(const rootStc of sTcs){
                   for(const {collection} of rootStc.collections){
                    for (const {story} of collection.storyIdList) {
                        if (!scores[story.id]){
                             scores[story.id] = 0;
                        }else{
             
                    scores[story.id] += 1
             
            }
                    }}}}
          
            return scores;
        }
            
        const getRecommendedCollections=async (colId)=>{
            const scores = {};
            const collection = await prisma.collection.findFirst({where:{
                id:{
                    equals:colId
                }
            },include:{
                roles:{
                    include:{
                        profile:true
                    }
                },
                hashtags:{
                    include:{
                        hashtag:true
                    }
                },
                childCollections:{
                    include:{
                        parentCollection:true,
                        childCollection:true,
                    },
                    where:{
                        childCollection:{
                            isPrivate:{
                                equals:false
                            }
                        }
                    }
                },
                parentCollections:{
                    include:{
                        parentCollection:true,
                        childCollection:true
                    },
              where:{
                parentCollection:{
                    isPrivate:{
                        equals:false
                    }
                }
              }
                    
                
                }
            }})
            let childIds = collection.childCollections.map(col=>col.id)
            // .map(col=>col.id)
            let parentIds = collection.childCollections.map(col=>col.id)

           let collections = await prisma.collectionToCollection.findMany({where:{
                OR:[{parentCollection:{
                    id:{in:[...parentIds,...childIds]}
                    ,isPrivate:true
                },childCollection:{
                    isPrivate:{
                        equals:false
                    }
                }}]
            }})
            
            for(const cTc of collections){
                
                    
                    if (!scores[cTc.childCollectionId]) { scores[sTc.childCollectionId] = 0;}
                    else{
                        scores[cTc.childCollectionId] += 1;
                    }
            
    
         
   
           return Object.entries(scores)
             .sort((a, b) => b[1] - a[1]) // Sort by score
             .map(([colId]) => colId); // Return sorted story IDs
         };
          
        }
    
          const getCollectionCollaborativeScores = async (profileId,colId) => {
            const scores = {};
            const collection = await prisma.collection.findFirst({where:{
                id:{equals:colId}
            },include:{
                storyIdList:{
                    include:{
                        story:true
                    }
                }
            }})
           const profile =  await  prisma.profile.findFirst({where:{id:{equals:profileId}},
                include:{
                    rolesToCollection:{
                        include:{
                            collection:{
                                include:{
                                    storyIdList:{
                                        include:{
                                            story:true
                                        }
                                    }
                                }
                            }
                        }
                    },
                    rolesToStory:{
                        include:{
                            story:true
                        }
                    },
                   collections:{
                    include:{
                        parentCollections:{include:{
                            childCollection:{
                                include:{
                                    parentCollections:{
                                        include:{
                                            parentCollection:true,
                                            childCollection:{
                                                include:{
                                                    storyIdList:{
                                                        include:{
                                                            story:true
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    },
                                    storyIdList:{
                                        include:{
                                            story:true
                                        }
                                    }
                                }
                            } 
                        }},
                        profile:true,
                        childCollections:{include:{
                            childCollection:{
                                include:{
                                    parentCollections:true,
                                    storyIdList:{
                                        include:{
                                            story:true
                                        }
                                    }
                                }
                            }
                        }},
                    
                    }
                   }
                    
                }})
       
            for(const roles of profile.rolesToCollection){
                
            }
            //Iterate through collections of users
           for(const cTc of profile.collections){
            //Pick children collections of profile
            const childCollectionStorieIds = cTc.childCollections.map(child=>child.childCollection.storyIdList).flat().map(sTc=>sTc.storyId).filter(x=>x)
       
                 let currentStories= collection.storyIdList.map(st=>st.id)
                const sTcList = await prisma.storyToCollection.findMany({
                    where:{
                        storyId:{
                            in:childCollectionStorieIds
                        },
                     
                        collectionId:{
                            not:colId
                        }
                    },include:{
                        collection:{
                            include:{
                                storyIdList:{
                                    
                                    include:{
                                        
                                        story:true
                                    },
                                    where:{
                                        story:{
                                            id:{
                                                notIn:currentStories
                                            },
                                            isPrivate:{
                                                equals:false
                                            }
                                            ,authorId:{
                                                not:profileId
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                })
    
        for(const sTc of sTcList){
            // for (const like of sTc.storyIdList) {
                
                if (!scores[sTc.storyId]) { scores[sTc.storyId] = 0;}
                else{
                    scores[sTc.storyId] += 1;
                }
        
    
        } }
        return scores;
    
    }
      
    

    const getCollectionStoryRecommendations = async (profileId,colId) => {
      const col = await prisma.collection.findFirst({where:{
            id:{
                equals:colId
            }
        },include:{
            roles:{
                include:{
                    profile:true
                }
            },
            hashtags:{
                include:{
                    hashtag:{
                        include:{
                            collections:{
                                include:{
                                    collection:{
                                        include:{
                                            storyIdList:{
                                                include:{
                                                    story:{
                                                        include:{
                                                            storyLikes:true,
                                                            storyHistory:true
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            },
            storyIdList:{
                include:{
                    story:{
                        include:{
                            hashtags:{
                                include:{
                                    hashtag:true
                                }
                            }
                        }
                    }
                }
            }
        }})
  
       
       

        const contentBasedScores = await getCollectionContentBasedScores(colId)
    
        const collaborativeScores = await getCollectionCollaborativeScores(profileId)

         const hybridScores = {};
         for (let storyId in collaborativeScores) {
        
           hybridScores[storyId] = 0.7 *collaborativeScores[storyId]  + 0.3 * (contentBasedScores[storyId] || 0);
         }
      

        return Object.entries(hybridScores)
          .sort((a, b) => b[1] - a[1]) // Sort by score
          .map(([storyId]) => storyId); // Return sorted story IDs
      };

      router.get("/recommendations",authMiddleware,async(req,res)=>{
        let profile = req.user.profiles[0]
        try{
        if(profile){
        const collaborativeScores = await getCollectionCollaborativeScores(profile.id)
     
        let sorted = Object.entries(collaborativeScores)
        .sort((a, b) => b[1] - a[1]) // Sort by score
        .map(([storyId]) => storyId);
      
        let collections= await prisma.collection.findMany({where:{
        id:{
            in:sorted,
            },profileId:{
                not:profile.id
            },isPrivate:{
                equals:false
            }},include:{
                parentCollections:{
                    include:{
                        parentCollection:{
                            select:{
                                id:true
                            }
                        }
                    }
                },
                childCollections:{
                    where:{
                        childCollection:{
                            isPrivate:{
                                equals:false,
                            }
                        }
                    },
                    include:{
                        childCollection:{
                            
                            include:{
                                
                                childCollections:{
                                    include:{
                                        
                                        childCollection:{
                                            
                                            include:{
                                                storyIdList:{
                                                    include:{
                                                        story:true
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                },
                roles:{
                    include:{
                        profile:true,
                    }
                },
                storyIdList:{
                    include:{
                        story:{
                            include:{
                                author:true
                            }
                        }
                    }
                }
            },
            
        })
        if(collections.length==0){
          collections=  await prisma.collection.findMany({where:{
                isPrivate:false,
            profileId:{
                not:profile.id
            }}})
        }

        res.json({collections:collections})}
    
}catch(error){
    res.status(error.status || 500).json({ error: error.message });
}})
    router.get("/:id/recommendations",async (req,res)=>{
        try{
        if(req.params.id){
const recommendations = await getRecommendedCollections(req.params.id)
      let collections= await prisma.collection.findMany({where:{
        id:{
            in:recommendations,
            not:req.params.id
            },isPrivate:{
                equals:false
            }},include:{
                parentCollections:{
                    include:{
                        parentCollection:{
                            select:{
                                id:true
                            }
                        }
                    }
                }
            },
        })

        res.json({collections:collections})}
    }catch(err){
        console.log(err)
        res.json(err)
    }
    })
    router.get("/:id/story/recommendations",authMiddleware,async(req,res)=>{
        try{
        let profile = req.user.profiles[0]
        let recommendations = await getCollectionStoryRecommendations(profile.id,req.params.id)
        let pages = await prisma.story.findMany({where:{
            id:{in:recommendations},
            
        },include:{
            author:true
        }})
    
        let list =pages.filter(page=>page!=null)
     res.json(
        {pages:list})
     }catch(err){
        res.json(err)
     }
    })
    router.get("/",async (req,res)=>{
        let {type} =req.query
        //GET ALL PUBLIC COLLECTIONS
        try{
               let collections = await prisma.collection.findMany(
            {orderBy:{
                
                    updated:"desc"},where:{isPrivate:{equals:false}},include:{
                        parentCollections:{
                            include:{
                                parentCollection:{
                                    select:{
                                        id:true
                                    }
                                }
                            }
                        },
                        profile:true,
                    childCollections:{
                        include:{
                            childCollection:true
                        }
                    },
                storyIdList:{
                    include:{
                        story:true
                    }
                },
                roles:{
                    include:{
                        profile:true
                    }
                }
            }})
            if(type=="feedback"){
            collections = await prisma.collection.findMany(
            {orderBy:{
                
                    updated:"desc"},where:{AND:[{isPrivate:{
                        equals:true
                    }},{type:"feedback"},{roles:{}}]},include:{
                        parentCollections:{
                            include:{
                                parentCollection:{
                                    select:{
                                        id:true
                                    }
                                }
                            }
                        },
                        profile:true,
                    childCollections:{
                        include:{
                            childCollection:true
                        }
                    },
                storyIdList:{
                    include:{
                        story:true
                    }
                },
                roles:{
                    include:{
                        profile:true
                    }
                }
            }})
             collections = collections.filter(c => c.roles.length <= 5);
            }
      if (type === "feedback") {
     
    }

        res.status(200).json({data:collections})
        }catch(error){
            res.status(error.status || 500).json({ error: error.message });
        }


    })
    router.get("/profile/:id/approved", authMiddleware, async (req, res) => {
  try {
    const profileId = req.params.id;
    const currentUserId = req.user?.profiles?.[0]?.id;

    if (!/^[a-f\d]{24}$/i.test(profileId)) {
      return res.status(400).json({
        message: "Invalid profile ID.",
      });
    }

    if (!currentUserId) {
      return res.status(403).json({
        message: "No active profile.",
      });
    }

    const profile = await prisma.profile.findUnique({
      where: { id: profileId },
      select: {
        id: true,
        isPrivate: true,
      },
    });

    if (!profile) {
      return res.status(404).json({
        message: "Profile not found.",
      });
    }

    if (profile.isPrivate && currentUserId !== profileId) {
      const approvedFollow = await prisma.follow.findFirst({
        where: {
          followerId: currentUserId,
          followingId: profileId,
          approved: true,
        },
        select: { id: true },
      });

      if (!approvedFollow) {
        return res.status(404).json({
          message: "Profile not found.",
        });
      }
    }

    const parsedSkip = Number.parseInt(req.query.skip, 10);
    const parsedTake = Number.parseInt(req.query.take, 10);

    const skip = Number.isFinite(parsedSkip)
      ? Math.max(0, parsedSkip)
      : 0;

    const take = Number.isFinite(parsedTake)
      ? Math.min(Math.max(parsedTake, 1), 50)
      : 8;

    const portfolioWhere = {
      profileId,
      type: "portfolio",
      collection: {
        is: {
          isPrivate: false,
        },
      },
    };

    const [entries, totalCount] = await Promise.all([
      prisma.profileToCollection.findMany({
        where: portfolioWhere,
        skip,
        take,
        orderBy: [
          { created: "desc" },
          { id: "desc" },
        ],
        select: {
          id: true,
          created: true,
          collection: {
            select: {
              id: true,
              title: true,
              purpose: true,
              type: true,
              isPrivate: true,
              profileId: true,
              created: true,
              updated: true,
              storyIdList: {
                where: {
                  story: {
                    is: {
                      isPrivate: false,
                      status: { not: "draft" },
                    },
                  },
                },
                orderBy: [
                  { index: "asc" },
                  { id: "asc" },
                ],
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
                      status: true,
                      isPrivate: true,
                      created: true,
                      updated: true,
                    },
                  },
                },
              },
              childCollections: {
                where: {
                  childCollection: {
                    is: { isPrivate: false },
                  },
                },
                orderBy: [
                  { index: "asc" },
                  { id: "asc" },
                ],
                take: 4,
                select: {
                  id: true,
                  index: true,
                  childCollection: {
                    select: {
                      id: true,
                      title: true,
                      purpose: true,
                      type: true,
                      isPrivate: true,
                      profileId: true,
                      created: true,
                      updated: true,
                    },
                  },
                },
              },
            },
          },
        },
      }),

      prisma.profileToCollection.count({
        where: portfolioWhere,
      }),
    ]);

    const collections = entries
      .filter((entry) => entry.collection)
      .map((entry) => ({
        ...entry.collection,
        portfolioEntryId: entry.id,
        portfolioCreated: entry.created,
      }));

    return res.status(200).json({
      collections,
      totalCount,
      skip,
      take,
      hasMore: skip + collections.length < totalCount,
    });
  } catch (error) {
    console.error(
      "[GET /profile/:id/approved] Failed:",
      error
    );

    return res.status(500).json({
      message: "Unable to retrieve profile collections.",
    });
  }
});
router.get("/profile/:id/public", async (req, res) => {
  try {
    const profileId = req.params.id;

    // Validate Mongo ObjectId before querying Prisma.
    if (!/^[a-f\d]{24}$/i.test(profileId)) {
      return res.status(400).json({
        message: "Invalid profile ID.",
      });
    }

    // Safe pagination.
    const parsedSkip = Number.parseInt(req.query.skip, 10);
    const parsedTake = Number.parseInt(req.query.take, 10);

    const skip = Number.isFinite(parsedSkip)
      ? Math.max(0, parsedSkip)
      : 0;

    const take = Number.isFinite(parsedTake)
      ? Math.min(Math.max(parsedTake, 1), 50)
      : 8;

    // A public profile must be explicitly public.
    const profile = await prisma.profile.findUnique({
      where: { id: profileId },
      select: {
        id: true,
        isPrivate: true,
      },
    });

    // Do not reveal whether a private profile exists.
    if (!profile || profile.isPrivate !== false) {
      return res.status(404).json({
        message: "Profile not found.",
      });
    }

    // Only collections deliberately added to this profile's portfolio.
    const portfolioWhere = {
      profileId,
      type: "portfolio",
      collection: {
        is: {
          isPrivate: false,
        },
      },
    };

    const [entries, totalCount] = await Promise.all([
      prisma.profileToCollection.findMany({
        where: portfolioWhere,

        skip,
        take,

        orderBy: [
          { created: "desc" },
          { id: "desc" },
        ],

        select: {
          id: true,
          created: true,

          collection: {
            select: {
              id: true,
              title: true,
              purpose: true,
              type: true,
              isPrivate: true,
              profileId: true,
              created: true,
              updated: true,

              // Only public stories belonging to this portfolio collection.
              storyIdList: {
                where: {
                  story: {
                    is: {
                      isPrivate: false,
                      status: {
                        not: "draft",
                      },
                    },
                  },
                },

                orderBy: [
                  { index: "asc" },
                  { id: "asc" },
                ],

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
                      status: true,
                      isPrivate: true,
                      created: true,
                      updated: true,
                    },
                  },
                },
              },

              // First four PUBLIC child collections, in their existing order.
              childCollections: {
                where: {
                  childCollection: {
                    is: {
                      isPrivate: false,
                    },
                  },
                },

                orderBy: [
                  { index: "asc" },
                  { id: "asc" },
                ],

                take: 4,

                select: {
                  id: true,
                  index: true,

                  childCollection: {
                    select: {
                      id: true,
                      title: true,
                      purpose: true,
                      type: true,
                      isPrivate: true,
                      profileId: true,
                      created: true,
                      updated: true,
                    },
                  },
                },
              },
            },
          },
        },
      }),

      prisma.profileToCollection.count({
        where: portfolioWhere,
      }),
    ]);

    // Keep the existing frontend contract: `collections` is an array
    // of collection objects, not ProfileToCollection association records.
    const collections = entries
      .filter((entry) => entry.collection)
      .map((entry) => ({
        ...entry.collection,
        portfolioEntryId: entry.id,
        portfolioCreated: entry.created,
      }));

    return res.status(200).json({
      collections,
      totalCount,
      skip,
      take,
      hasMore: skip + collections.length < totalCount,
    });
  } catch (error) {
    console.error(
      "[GET /profile/:id/public] Failed to fetch public portfolio:",
      error
    );

    return res.status(500).json({
      message: "Unable to retrieve public profile collections.",
    });
  }
});

router.get("/:id/feed", optionalAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const profileId = req.user?.profiles?.[0]?.id;

    const skip = Math.max(
      0,
      Number.parseInt(req.query.skip, 10) || 0
    );

    const parsedTake = Number.parseInt(req.query.take, 10);
    const take = Number.isFinite(parsedTake)
      ? Math.min(Math.max(parsedTake, 1), 50)
      : 12;

    // --------------------------------------------------
    // 1. Fetch root collection
    // --------------------------------------------------

    const rootCollection = await prisma.collection.findUnique({
      where: { id },
      include: {
        roles: true,
      },
    });

    if (!rootCollection) {
      return res.status(404).json({
        error: "Collection not found.",
      });
    }

    // --------------------------------------------------
    // 2. Access helpers
    // --------------------------------------------------

    const getCollectionAccess = (collection) => {
      if (!collection) return false;

      if (profileId && collection.profileId === profileId) {
        return true;
      }

      if (
        profileId &&
        collection.roles?.some(
          (entry) =>
            entry.profileId === profileId &&
            entry.approved === true
        )
      ) {
        return true;
      }

      return collection.isPrivate !== true;
    };

    const getStoryAccess = (story, roles = []) => {
      if (!story) return false;

      if (profileId && story.authorId === profileId) {
        return true;
      }

      if (
        profileId &&
        roles.some(
          (entry) =>
            entry.profileId === profileId &&
            entry.approved === true
        )
      ) {
        return true;
      }

      return story.isPrivate !== true;
    };

    const getAccessInfo = (records, canView, ownerId) => {
      const userRole = profileId
        ? records?.find(
            (entry) => entry.profileId === profileId
          )
        : null;

      let status = "none";

      if (ownerId && profileId === ownerId) {
        status = "owner";
      } else if (userRole?.approved) {
        status = "approved";
      } else if (userRole && !userRole.approved) {
        status = "pending";
      } else if (canView) {
        status = "public";
      }

      return {
        canView,
        canRequest:
          Boolean(profileId) &&
          !canView &&
          status !== "pending",
        status,
      };
    };

    // --------------------------------------------------
    // 3. Check root access
    // --------------------------------------------------

    const rootCanView = getCollectionAccess(rootCollection);

    if (!rootCanView) {
      return res.status(403).json({
        error: "You cannot access this collection.",
      });
    }

    // --------------------------------------------------
    // 4. Find all nested collection IDs
    // --------------------------------------------------

    const visited = new Set([id]);
    let frontier = [id];

    while (frontier.length) {
      const relationships =
        await prisma.collectionToCollection.findMany({
          where: {
            parentCollectionId: {
              in: frontier,
            },
          },
          select: {
            childCollectionId: true,
          },
        });

      const nextFrontier = [];

      for (const relationship of relationships) {
        const childId = relationship.childCollectionId;

        if (!childId || visited.has(childId)) continue;

        visited.add(childId);
        nextFrontier.push(childId);
      }

      frontier = nextFrontier;
    }

    // --------------------------------------------------
    // 5. Fetch collections and their stories
    // --------------------------------------------------

    const collections = await prisma.collection.findMany({
      where: {
        id: {
          in: [...visited],
        },
      },
      include: {
        roles: true,
        storyIdList: {
          include: {
            story: {
              include: {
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

    // --------------------------------------------------
    // 6. Fetch story access relationships
    // --------------------------------------------------

    const storyIds = [
      ...new Set(
        collections.flatMap((collection) =>
          (collection.storyIdList || [])
            .map((relationship) => relationship.story?.id)
            .filter(Boolean)
        )
      ),
    ];

    const storyRoles = storyIds.length
      ? await prisma.roleToStory.findMany({
          where: {
            storyId: {
              in: storyIds,
            },
          },
          select: {
            storyId: true,
            profileId: true,
            role: true,
            approved: true,
          },
        })
      : [];

    const storyRolesById = new Map();

    for (const role of storyRoles) {
      const existing = storyRolesById.get(role.storyId) || [];

      existing.push(role);

      storyRolesById.set(role.storyId, existing);
    }

    const getStoryRoles = (storyId) =>
      storyRolesById.get(storyId) || [];

    // --------------------------------------------------
    // 7. Build preview representations
    // --------------------------------------------------

    const createStoryPreview = (story, access) => ({
      id: story.id,
      title: story.title,
      authorId: story.authorId,
      author: story.author,
      isPrivate: story.isPrivate,
      created: story.created,
      updated: story.updated,
      isPreview: true,
      access,
    });

    const createCollectionPreview = (collection, access) => ({
      id: collection.id,
      title: collection.title,
      purpose: collection.purpose,
      type: collection.type,
      isPrivate: collection.isPrivate,
      profileId: collection.profileId,
      created: collection.created,
      updated: collection.updated,

      // Preserve the existing relationship shape,
      // but never expose restricted story content.

      storyIdList: (collection.storyIdList || [])
        .filter((relationship) => relationship?.story)
        .map((relationship) => {
          const story = relationship.story;

          const storyAccess = getAccessInfo(
            getStoryRoles(story.id),
            false,
            story.authorId
          );

          return {
            ...relationship,
            story: createStoryPreview(story, {
              ...storyAccess,
              canView: false,
              canRequest: Boolean(profileId) &&
                storyAccess.status !== "pending",
            }),
          };
        }),

      roles: [],
      isPreview: true,
      access,
    });

    // --------------------------------------------------
    // 8. Build feed
    // --------------------------------------------------

    const feed = [];
    const seenCollections = new Set();
    const storyItemsById = new Map();

    for (const collection of collections) {
      const isRoot = collection.id === id;

      // Root is already authorized.
      // Nested collections can appear as previews
      // through an accessible root collection.

      const canViewCollection = getCollectionAccess(collection);

      const collectionAccess = getAccessInfo(
        collection.roles || [],
        canViewCollection,
        collection.profileId
      );

      // ------------------------------------------------
      // Add nested collections
      // ------------------------------------------------

      if (isRoot || seenCollections.has(collection.id)) {
        // Continue to story processing below.
      } else {
        seenCollections.add(collection.id);

        const type = String(collection.type || "").toLowerCase();

        const kind =
          type === "book"
            ? "book"
            : ["library", "archive"].includes(type)
              ? "collection"
              : "room";

        const content = canViewCollection
          ? {
              ...collection,

              // Only approved relationships are exposed.
              roles: (collection.roles || []).filter(
                (role) => role.approved === true
              ),

              // Sanitize restricted stories even inside
              // an otherwise accessible collection.
              storyIdList: (collection.storyIdList || [])
                .filter((relationship) => relationship?.story)
                .map((relationship) => {
                  const story = relationship.story;
                  const roles = getStoryRoles(story.id);

                  const canViewStory = getStoryAccess(
                    story,
                    roles
                  );

                  const access = getAccessInfo(
                    roles,
                    canViewStory,
                    story.authorId
                  );

                  return {
                    ...relationship,
                    story: canViewStory
                      ? {
                          ...story,
                          isPreview: false,
                          access,
                        }
                      : createStoryPreview(story, access),
                  };
                }),

              isPreview: false,
              access: collectionAccess,
            }
          : createCollectionPreview(
              collection,
              collectionAccess
            );

        feed.push({
          kind,
          content,
          updated: collection.updated || collection.created || null,
        });
      }

      // ------------------------------------------------
      // Add stories
      // ------------------------------------------------

      for (const relationship of collection.storyIdList || []) {
        const story = relationship?.story;

        if (!story?.id) continue;

        const roles = getStoryRoles(story.id);

        // A story inside a restricted collection is
        // presented as a preview through that collection,
        // even if the story has independent public status.

        const canViewStory =
          canViewCollection &&
          getStoryAccess(story, roles);

        const access = getAccessInfo(
          roles,
          canViewStory,
          story.authorId
        );

        const content = canViewStory
          ? {
              ...story,
              isPreview: false,
              access,
            }
          : createStoryPreview(story, {
              ...access,
              canView: false,
              canRequest:
                Boolean(profileId) &&
                access.status !== "pending",
            });

        const existing = storyItemsById.get(story.id);

        const item = {
          kind: "page",
          content,
          updated: story.updated || story.created || null,
          sourceCollectionId: collection.id,
        };

        // If the same story appears in multiple collections,
        // prefer its full representation over a preview.

        if (!existing || (!existing.content.isPreview && content.isPreview)) {
          if (!existing || existing.content.isPreview) {
            storyItemsById.set(story.id, item);
          }
        } else if (existing.content.isPreview && !content.isPreview) {
          storyItemsById.set(story.id, item);
        }
      }
    }

    feed.push(...storyItemsById.values());

    // --------------------------------------------------
    // 9. Chronological sorting
    // --------------------------------------------------

    feed.sort((a, b) => {
      const aDate = new Date(a.updated || 0).getTime();
      const bDate = new Date(b.updated || 0).getTime();

      if (bDate !== aDate) return bDate - aDate;

      return String(a.content?.id || "").localeCompare(
        String(b.content?.id || "")
      );
    });

    // --------------------------------------------------
    // 10. Pagination
    // --------------------------------------------------

    const totalCount = feed.length;
    const items = feed.slice(skip, skip + take);

    return res.status(200).json({
      items,
      totalCount,
      skip,
      take,
      hasMore: skip + take < totalCount,
    });

  } catch (error) {
    console.error("GET COLLECTION FEED ERROR:", {
      message: error.message,
      code: error.code,
      meta: error.meta,
      stack: error.stack,
    });

    return res.status(500).json({
      error: "Unable to load collection feed.",
    });
  }
});
router.get("/:id/feed/stories", withBlocks, async (req, res) => {
  try {
    const id = req.params.id;
    const profileId = req.user?.profiles?.[0]?.id;
    const blockedProfileIds = new Set(req.blockedProfileIds ?? []);

    const skip = Math.max(0, Number(req.query.skip ?? 0));
    const take = Math.max(1, Number(req.query.take ?? 20));

    const home = await prisma.collection.findUnique({
      where: { id },
      select: {
        id: true,
        title: true,
        profileId: true,
        isPrivate: true,
        roles: {
          select: {
            profileId: true,
            role: true,
            approved: true,
          },
        },
        childCollections: {
          select: {
            childCollection: {
              select: {
                id: true,
                title: true,
                type: true,
                profileId: true,
                isPrivate: true,
                roles: {
                  select: {
                    profileId: true,
                    role: true,
                    approved: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!home) {
      return res.status(404).json({
        error: "Collection not found.",
      });
    }

    // Check access to the requested parent collection.
    const homeRole = home.roles.find(
      (role) => role.profileId === profileId
    );

    const isHomeOwner = home.profileId === profileId;

    const canViewHome =
      !home.isPrivate ||
      isHomeOwner ||
      homeRole?.approved === true;

    if (!canViewHome) {
      return res.status(403).json({
        error: "You do not have access to this collection.",
      });
    }

    const childCollections = (home.childCollections ?? [])
      .map((item) => item.childCollection)
      .filter(Boolean);

    const childCollectionMap = new Map(
      childCollections.map((collection) => [
        collection.id,
        collection,
      ])
    );

    const childIds = [...childCollectionMap.keys()];

    // Fetch stories directly in the parent and in its child collections.
    const [directStories, childStories] = await Promise.all([
      prisma.story.findMany({
        where: {
          collections: {
            some: {
              collectionId: id,
            },
          },
        },
        include: {
          author: {
            select: {
              id: true,
              username: true,
              profilePic: true,
            },
          },
          collections: {
            include: {
              collection: {
                select: {
                  id: true,
                  title: true,
                  type: true,
                  isPrivate: true,
                },
              },
            },
          },
        },
      }),

      childIds.length
        ? prisma.story.findMany({
            where: {
              collections: {
                some: {
                  collectionId: {
                    in: childIds,
                  },
                },
              },
            },
            include: {
              author: {
                select: {
                  id: true,
                  username: true,
                  profilePic: true,
                },
              },
              collections: {
                include: {
                  collection: {
                    select: {
                      id: true,
                      title: true,
                      type: true,
                      isPrivate: true,
                    },
                  },
                },
              },
            },
          })
        : Promise.resolve([]),
    ]);

    // Keep the existing scoring behavior.
    const mergedStories = mergeScoredStories([
      ...directStories,
      ...childStories,
    ]);

    // Remove duplicate stories while preserving the scoring order.
    const uniqueStories = [];
    const seenStoryIds = new Set();

    for (const story of mergedStories) {
      if (!story?.id || seenStoryIds.has(story.id)) {
        continue;
      }

      seenStoryIds.add(story.id);
      uniqueStories.push(story);
    }

    const storyIds = uniqueStories.map((story) => story.id);

    // Fetch this viewer's story roles in one query.
    // This includes pending requests as well as approved roles.
    const storyRoles = profileId && storyIds.length
      ? await prisma.roleToStory.findMany({
          where: {
            profileId,
            storyId: {
              in: storyIds,
            },
          },
          select: {
            storyId: true,
            role: true,
            approved: true,
          },
        })
      : [];

    const storyRoleMap = new Map(
      storyRoles.map((role) => [role.storyId, role])
    );

    const getCollectionAccess = (collection) => {
      const role = collection.roles?.find(
        (item) => item.profileId === profileId
      );

      const isOwner = collection.profileId === profileId;

      const canView =
        !collection.isPrivate ||
        isOwner ||
        role?.approved === true;

      return {
        canView,
        canRequest: !canView && !role,
        status: canView
          ? isOwner
            ? "owner"
            : role?.approved
              ? "approved"
              : "public"
          : role
            ? "pending"
            : "restricted",
        role: role?.role ?? null,
      };
    };

    const getStoryAccess = (story) => {
      const role = storyRoleMap.get(story.id);
      const isAuthor = story.authorId === profileId;

      const canView =
        !story.isPrivate ||
        isAuthor ||
        role?.approved === true;

      return {
        canView,
        canRequest: !canView && !role,
        status: canView
          ? isAuthor
            ? "owner"
            : role?.approved
              ? "approved"
              : "public"
          : role
            ? "pending"
            : "restricted",
        role: role?.role ?? null,
      };
    };

    const homeAccess = getCollectionAccess(home);

    const items = [];

    for (const story of uniqueStories) {
      // Never expose stories from profiles blocked in either direction.
      if (
        story.authorId &&
        blockedProfileIds.has(story.authorId)
      ) {
        continue;
      }

      const storyAccess = getStoryAccess(story);

      // Determine which of the requested parent or its children
      // actually contain this story.
      const storyCollectionIds = (story.collections ?? [])
        .map((entry) => entry.collectionId)
        .filter(Boolean);

      const belongsToHome = storyCollectionIds.includes(id);

      const belongsToChildren = storyCollectionIds.filter(
        (collectionId) => childCollectionMap.has(collectionId)
      );

      const paths = [];

      if (belongsToHome) {
        paths.push({
          collection: home,
          access: homeAccess,
        });
      }

      for (const childId of belongsToChildren) {
        const collection = childCollectionMap.get(childId);

        paths.push({
          collection,
          access: getCollectionAccess(collection),
        });
      }

      // A story may be included through more than one collection.
      // Full access through any valid path takes precedence.
      const accessiblePath = paths.find(
        (path) => path.access.canView
      );

      if (accessiblePath && storyAccess.canView) {
        items.push({
          ...story,
          isPreview: false,
          access: {
            canView: true,
            canRequest: false,
            status: storyAccess.status,
            role: storyAccess.role,
            collection: accessiblePath.access,
          },
        });

        continue;
      }

      // A public parent can expose restricted descendants as previews.
      // A private parent does not make its restricted descendants
      // discoverable through this feed.
      if (!home.isPrivate && paths.length) {
        const previewPath =
          accessiblePath ?? paths[0];

        const collectionAccess = previewPath.access;

        items.push({
          id: story.id,
          title: story.title,
          author: story.author,
          isPrivate: true,
          isPreview: true,
          collections: paths.map(({ collection }) => ({
            collectionId: collection.id,
            collection: {
              id: collection.id,
              title: collection.title,
              type: collection.type,
              isPrivate: collection.isPrivate,
            },
          })),
          access: {
            canView: false,
            canRequest:
              storyAccess.canRequest ||
              collectionAccess.canRequest,
            canRequestStory: storyAccess.canRequest,
            canRequestCollection: collectionAccess.canRequest,
            status:
              storyAccess.status === "pending" ||
              collectionAccess.status === "pending"
                ? "pending"
                : "restricted",
            storyRole: storyAccess.role,
            collectionRole: collectionAccess.role,
          },
        });
      }
    }

    const paged = items.slice(skip, skip + take);

    return res.json({
      items: paged,
      totalCount: items.length,
    });
  } catch (error) {
    console.error("GET collection feed stories error:", error);

    return res.status(500).json({
      error: "Unable to load collection stories.",
    });
  }
});


  router.get("/profile/:id/protected", authMiddleware, async (req, res) => {
  try {
    const skip = parseInt(req.query.skip) || 0;
    const take = parseInt(req.query.take) || 20;

    const profileId = req.params.id;

    const [colList, roleList] = await Promise.all([
      prisma.collection.findMany({
        where: {
          profile: { id: profileId },
        },
        include: {
          storyIdList: {
            include: { story: { include: { author: true } } },
          },
          profile: true,
          childCollections: true,
          location: true,
        },
      }),

      prisma.roleToCollection.findMany({
        where: { profileId },
        include: {
          collection: {
            include: {
              storyIdList: {
                include: { story: { include: { author: true } } },
              },
              profile: true,
              childCollections: true,
              location: true,
            },
          },
        },
      }),
    ]);

    const all = [
      ...colList,
      ...roleList.map(r => r.collection),
    ];

    const uniqueMap = new Map();
    for (const c of all) {
      uniqueMap.set(c.id, c);
    }

    const unique = Array.from(uniqueMap.values());
    const totalCount = unique.length;

    const paginated = unique
      .sort((a, b) => new Date(b.updated) - new Date(a.updated))
      .slice(skip, skip + take);

    res.status(200).json({
      collections: paginated,
      skip,
      take,
      totalCount,
      hasMore: skip + take < totalCount,
    });
  } catch (err) {
    res.status(400).send({ error: err });
  }
});

    router.get("/public/library",async (req,res)=>{
        try{
            const libraries = await prisma.collection.findMany({
                orderBy:{
                    updated:"desc"},
            where:{
                AND:[{isPrivate:{
                    equals:false
                }},{
                    childCollections:{
                        some: {}
                    }
                }]
            }})
            const adminCols = libraries.filter(book=>book.priority>90).sort((a,b)=>b.priority-a.priority)
          
const otherCols = libraries.filter(book=>book.priority<90)
            res.json({libraries:[...adminCols,...otherCols]})
        }catch(e){
      
        res.json({error:e})
        }
    })
   
    router.get("/:id/profile/:profileId",async (req,res)=>{
        try{
           let found = prisma.roleToCollection.findUniqueOrThrow({
                where:{
                   AND:{
                    collection:{
                        id:{
                            equals: req.params.id
                        }
                    },
                    profile:{
                        id:{
                            equals: req.params.profileId
                        }
                    }
                   }
                }
            })
            res.status(200).json({
                isMember:true,
                role:found
            })

        }catch(e){

            res.json({isMember:false,
                                message:"Profile is not member of collection"
            })
        }
    })
    router.get("/public/book",async (req,res)=>{
        //GET ALL PUBLIC BOOKS
        try{
        const books  = 
            await prisma.collection.findMany({
                orderBy:{
                    updated:"desc"},
                where:{
                    AND:{  
                        isPrivate:{equals:false},
                            childCollections:{
                                none:{}
                            },
                        
            }}
        ,include:{
            childCollections:true,
            storyIdList:{
                include:{story:{include:{author:true}}}  
              },
            roles:{
                include:{
                    profile:true,
                }
            },
            profile:true
        }})
        let adminCols = books.filter(book=>book.priority>90).sort((a,b)=>b.priority-a.priority)
        let otherCols = books.filter(book=>book.priority<90)
    

        res.json({books:[...adminCols,...otherCols]})
    }catch(error){
        res.status(error.status || 500).json({ error: error.message });
    }
    })
    router.get("/:id",async (req,res)=>{

        //GET COLLECTION
        try{
       let collection = await getCollectionById(req.params.id)
       
        res.status(200).json({collection:collection})
    }catch(error){
      res.status(error.status || 500).json({ error: error.message });
       
    }
    })
 
router.get(
  '/col/:id/access',
  authMiddleware,
  async (req, res) => {
    try {
      const { id } = req.params;

      if (!req.user?.profiles?.length) {
        return res.status(401).json({
          error: 'Unauthorized',
        });
      }

      const currentProfile = req.user.profiles[0];

      const collection = await prisma.collection.findUnique({
        where: { id },
        select: {
          id: true,
          title: true,
          profileId: true,
          isPrivate: true,
          isOpenCollaboration: true,
          followersAre: true,
          type: true,
          profile: true,
          roles: {
            where: {
              profileId: currentProfile.id,
            },
            select: {
              id: true,
              role: true,
              profileId: true,
            },
          },
        },
      });

      if (!collection) {
        return res.status(404).json({
          error: 'Collection not found',
        });
      }

      return res.json({
        collection,
        role: collection.roles?.[0] ?? null,
      });

    } catch (error) {
      console.error('Error fetching collection access:', error);

      return res.status(500).json({
        error: 'Failed to fetch collection access',
      });
    }
  }
);

router.get('/col/:id/protected', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;

    if (!req.user || !req.user.profiles?.length) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const currentProfile = req.user.profiles[0];
    const collection = await getCollectionById(id);

    if (!collection) {
      return res.status(404).json({ error: 'Collection not found' });
    }

    const sightArr = ['reader', 'commenter', 'editor', 'writer'];

    // ---------- OWNER ----------
    if (collection.profileId === currentProfile.id) {
      return res.json({ collection });
    }

    // ---------- ROLE ----------
    if (collection.roles?.length) {
      const found = collection.roles.find(
        (r) => r?.profileId === currentProfile.id
      );

 if (
  found?.approved == true &&
  sightArr.includes(found.role)
) {
  return res.json({ collection });
}
    }

    // ---------- PUBLIC ----------
    if (!collection.isPrivate) {
      return res.json({ collection });
    }

    // ---------- PARENT ----------
    if (collection.parentCollections?.length) {
      for (const cTc of collection.parentCollections) {
        const parent = cTc.parentCollection;
        if (!parent) continue;

        if (parent.profileId === currentProfile.id) {
          return res.json({ collection });
        }

        if (!parent.isPrivate) {
          return res.json({ collection });
        }

        const found = parent.roles?.find(
          (r) => r?.profileId === currentProfile.id
        );

    if (
  found?.approved == true &&
  sightArr.includes(found.role)
) {
  return res.json({ collection });
}
      }
    }

    // ---------- DENY ----------
    return res.status(403).json({
      error: 'Access denied: user cannot view this collection',
    });

  } catch (error) {
    console.error('Error fetching collection:', error);
    res.status(500).json({ error: 'Failed to fetch collection' });
  }
});
router.get("/:id/collection/protected",authMiddleware,async (req,res)=>{
    const {id}=req.params
try{
    const collections =await prisma.collectionToCollection.findMany(
        {where:
            {parentCollectionId:{
                equals:id
            }
        },include:{
            childCollection:{
                include:{
                    storyIdList:{
                        include:{story:{include:{author:true}}}  
                      },
                    childCollections:true,
                    roles:{
                        include:{
                            profile:true,
                        }
                    },
                    profile:true
                }
            },
            parentCollection:true,
            profile:true,
        
        }})
   
        res.json({collections})
    }catch(error){
        console.log(error)
        res.status(error.status || 500).json({ error: error.message });
    }
})
router.get("/:id/collection/public",async (req,res)=>{
    const {id}=req.params
try{
    let collection = await prisma.collection.findFirst({where:{
        id:{equals:id}
    },include:{
        profile:true,
        childCollections:{
            
            include:{
                parentCollection:{
                    include:{
                        storyIdList:{
                            include:{
                                story:true
                            }
                        }
                    }
                },
                childCollection:{
            
                    include:{
                    
                        storyIdList:{
                            include:{
                                story:{include:{
                                    author:true
                                }
                                }
                            }
                        },
                        parentCollections:true,
                        childCollections:{

                            include:{
                                
                                childCollection:{
                                    include:{
                                        
                                        storyIdList:{
                                            include:{
                                                story:{
                                                    include:{
                                                        author:true
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }}})
    if(collection.isPrivate==false){

  

    res.json({list:collection.childCollections})
    }else{
        throw new Error("Private")
    }
}catch(error){
    console.log(error)
    res.status(error.status || 500).json({ error: error.message });
}
})

router.post("/:id/collection", authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { list, profile } = req.body;

    // Remove empty and duplicate IDs.
    const childIds = [
      ...new Set((list || []).filter(Boolean)),
    ];

    if (!childIds.length) {
      return res.status(400).json({
        error: "No collections provided.",
      });
    }

    // Find relationships that already exist.
    const existing = await prisma.collectionToCollection.findMany({
      where: {
        parentCollectionId: id,
        childCollectionId: {
          in: childIds,
        },
      },
      select: {
        childCollectionId: true,
      },
    });

    const existingIds = new Set(
      existing.map((item) => item.childCollectionId)
    );

    // Create only relationships that don't already exist.
    const newChildIds = childIds.filter(
      (childId) => !existingIds.has(childId)
    );

    await Promise.all(
      newChildIds.map((childId) =>
        prisma.collectionToCollection.create({
          data: {
            childCollection: {
              connect: {
                id: childId,
              },
            },
            parentCollection: {
              connect: {
                id,
              },
            },
            profile: {
              connect: {
                id: profile.id,
              },
            },
          },
        })
      )
    );

    // Update the parent collection.
    await prisma.collection.update({
      where: { id },
      data: {
        type: "library",
        updated: new Date(),
      },
    });

    let collection = null;

    // Preserve existing single-item response behavior.
    if (childIds.length === 1) {
      collection = await prisma.collection.findFirst({
        where: {
          id: childIds[0],
        },
        include: {
          profile: true,
          parentCollections: {
            select: {
              id: true,
              parentCollectionId: true,
            },
          },
          childCollections: {
            include: {
              childCollection: true,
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
    } else {
      collection = await prisma.collection.findFirst({
        where: {
          id,
        },
        include: {
          profile: true,
          parentCollections: {
            select: {
              id: true,
              parentCollectionId: true,
            },
          },
          childCollections: {
            include: {
              childCollection: true,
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
    }

    return res.json({ collection });

  } catch (error) {
    console.log(error);

    return res.status(500).json({
      error: error.message || "Unable to add collections.",
    });
  }
});


router.post("/:id/story", authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { list = [], profile } = req.body;

    if (!Array.isArray(list) || !profile?.id) {
      return res.status(400).json({
        error: "A valid story list and profile are required.",
      });
    }

    // Normalize strings and Story objects into story IDs.
    const storyIds = [
      ...new Set(
        list
          .filter(Boolean)
          .map((item) =>
            typeof item === "string" ? item : item?.id
          )
          .filter(Boolean)
      ),
    ];

    if (!storyIds.length) {
      return res.status(400).json({
        error: "No valid story IDs provided.",
      });
    }

    // Only create relationships that don't already exist.
    const existing = await prisma.storyToCollection.findMany({
      where: {
        collectionId: id,
        storyId: { in: storyIds },
      },
      select: {
        storyId: true,
      },
    });

    const existingIds = new Set(
      existing.map((item) => item.storyId)
    );

    const newStoryIds = storyIds.filter(
      (storyId) => !existingIds.has(storyId)
    );

    await Promise.all(
      newStoryIds.map((storyId) =>
        prisma.storyToCollection.create({
          data: {
            story: {
              connect: { id: storyId },
            },
            collection: {
              connect: { id },
            },
            profile: {
              connect: { id: profile.id },
            },
          },
        })
      )
    );

    const col = await prisma.collection.update({
      where: { id },
      data: {
        updated: new Date(),
      },
      include: {
        storyIdList: {
          include: {
            story: {
              include: {
                author: true,
              },
            },
          },
        },
        childCollections: true,
        roles: {
          include: {
            profile: true,
          },
        },
        profile: true,
      },
    });

    const stories = await prisma.story.findMany({
      where: {
        id: { in: storyIds },
      },
      include: {
        collections: {
          select: {
            id: true,
            collectionId: true,
          },
        },
      },
    });

    return res.json({ collection: col, stories });
  } catch (error) {
    console.error("Add stories to collection error:", error);

    return res.status(500).json({
      error: error.message || "Failed to add stories to collection.",
    });
  }
});

    router.delete("/colToCol/:id",async (req,res)=>{
        //REMOVE COLLECTION FROM COLLECTION
        const {id}=req.params

        try{
          let ptc = await prisma.collectionToCollection.findFirst({where:{id:{
                equals:id
            }}})
            if(ptc){
                await prisma.collectionToCollection.delete({where:{
                    id:id
                }})
      let collection =await prisma.collection.findFirst({where:{
        id:{equals:ptc.childCollectionId}},include:{
            profile:true,
            storyIdList:true,
            childCollections:true,
            parentCollections:{
                select:{
                    id:true,
                    parentCollectionId:true
                }
            }}
        })
      
        res.json({collection,message:"Deleted Successfully"})
            }else{
res.json({message:"Already Deleted"})
            }


}catch(error){
console.log(error)
        res.status(error.status || 500).json({ error: error.message });
}})



router.delete("/storyToCol/:stId",authMiddleware,async (req,res)=>{
    //DELETE STORY FROM COLLECTION
    try{
    const {stId}=req.params
   let stc= await prisma.storyToCollection.findFirst({where:{
        id:stId
    },include:{
        story:true
    }})
    await prisma.storyToCollection.delete({where:{
        id:stId
    }})
   let collection = await prisma.collection.findMany({where:{
        id:stc.collectionId
    },include:{
        storyIdList:{
            include:{
                story:true
            }
        },
        childCollections:{
            include:{
                childCollection:true
            }
        }
    }})

    res.json({collection,story:stc.story,message:"Deleted Successfully"})
}catch(error){

res.status(error.status || 500).json({ error: error.message });
}

})
    router.delete("/collection/",authMiddleware,async (req,res)=>{

    })
    router.delete("/:id",authMiddleware,async (req,res)=>{
        //DELETE COLLECTION
        try{
        const {id} = req.params
        await prisma.roleToCollection.deleteMany({where:{
            collectionId:{
                equals:id
            }
        }})
  
        await prisma.userCollectionHistory.deleteMany({where:{
            collectionId:{
                equals:id
            }
        }})
        await prisma.storyToCollection.deleteMany({where:{
            collection:{
                id:{equals:id}
            }
        }})
  
        await prisma.collectionToCollection.deleteMany({where:{
            OR:[{childCollection:{
                id:{equals:id}
            }},{parentCollectionId:{
                equals:id
            }}]
        }})
        await prisma.profileToCollection.deleteMany({where:{
            collectionId:{
                equals:id
            }
        }})
        await prisma.hashtagCollection.deleteMany({where:{
            collectionId:{
                equals:id
            }
        }})
        await prisma.collection.delete({where:{
            id: id
        }})
     await client.deleteObject({
      indexName:indexNames.collection,
      objectID:id
      
    
    })
        res.status(202).json({message:"success"})
    }catch(error){
    res.status(error.status || 500).json({ error: error.message });
    }
    })
    const canEditCollection = (collection, profileId) => {
  if (!collection || !profileId) return false;

  if (collection.profileId === profileId) return true;

  return (collection.roles || []).some(
    (role) =>
      role.profileId === profileId &&
      role.approved === true &&
      ["owner", "editor"].includes(role.role)
  );
};

router.patch("/:id/content", authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const profileId = req.user?.profiles?.[0]?.id;

    if (!profileId) {
      return res.status(401).json({ error: "Profile not found." });
    }

    const { storyToCol, colToCol } = req.body;

    if (!Array.isArray(storyToCol) || !Array.isArray(colToCol)) {
      return res.status(400).json({
        error: "storyToCol and colToCol must both be arrays.",
      });
    }

    const existingCollection = await prisma.collection.findUnique({
      where: { id },
      include: {
        storyIdList: true,
        childCollections: true,
        roles: true,
      },
    });

    if (!existingCollection) {
      return res.status(404).json({ error: "Collection not found." });
    }

    if (!canEditCollection(existingCollection, profileId)) {
      return res.status(403).json({
        error: "You cannot edit this Room's contents.",
      });
    }

    // --------------------------------------------------
    // Validate Page relationships
    // --------------------------------------------------

    const storyIds = new Set();
    const storyRelationshipIds = new Set();

    for (const [index, relation] of storyToCol.entries()) {
      if (!relation?.id || !relation?.story?.id) {
        return res.status(400).json({
          error: `storyToCol[${index}] requires id and story.id.`,
        });
      }

      if (storyRelationshipIds.has(relation.id)) {
        return res.status(400).json({
          error: `Duplicate Page relationship: ${relation.id}`,
        });
      }

      if (storyIds.has(relation.story.id)) {
        return res.status(400).json({
          error: `Page appears more than once: ${relation.story.id}`,
        });
      }

      storyRelationshipIds.add(relation.id);
      storyIds.add(relation.story.id);
    }

    // --------------------------------------------------
    // Validate child Room relationships
    // --------------------------------------------------

    const childIds = new Set();
    const collectionRelationshipIds = new Set();

    for (const [index, relation] of colToCol.entries()) {
      if (!relation?.id || !relation?.childCollection?.id) {
        return res.status(400).json({
          error: `colToCol[${index}] requires id and childCollection.id.`,
        });
      }

      if (collectionRelationshipIds.has(relation.id)) {
        return res.status(400).json({
          error: `Duplicate Room relationship: ${relation.id}`,
        });
      }

      if (childIds.has(relation.childCollection.id)) {
        return res.status(400).json({
          error: `Child Room appears more than once: ${relation.childCollection.id}`,
        });
      }

      if (relation.childCollection.id === id) {
        return res.status(400).json({
          error: "A Room cannot contain itself.",
        });
      }

      collectionRelationshipIds.add(relation.id);
      childIds.add(relation.childCollection.id);
    }

    // --------------------------------------------------
    // Confirm submitted relationships belong to this Room
    // --------------------------------------------------

    const existingStoryIds = new Set(
      existingCollection.storyIdList.map((relation) => relation.id)
    );

    const existingChildIds = new Set(
      existingCollection.childCollections.map((relation) => relation.id)
    );

    for (const relation of storyToCol) {
      if (!existingStoryIds.has(relation.id)) {
        return res.status(400).json({
          error: `Page relationship does not belong to this Room: ${relation.id}`,
        });
      }
    }

    for (const relation of colToCol) {
      if (!existingChildIds.has(relation.id)) {
        return res.status(400).json({
          error: `Room relationship does not belong to this Room: ${relation.id}`,
        });
      }
    }

    // --------------------------------------------------
    // Normalize shared Page + Room ordering
    // --------------------------------------------------

    const submittedItems = [
      ...storyToCol.map((relation) => ({
        type: "story",
        relation,
      })),
      ...colToCol.map((relation) => ({
        type: "collection",
        relation,
      })),
    ];

    submittedItems.sort((a, b) => {
      const aIndex = Number(a.relation.index);
      const bIndex = Number(b.relation.index);

      const validA = Number.isInteger(aIndex);
      const validB = Number.isInteger(bIndex);

      if (validA && validB && aIndex !== bIndex) {
        return aIndex - bIndex;
      }

      if (validA !== validB) {
        return validA ? -1 : 1;
      }

      return a.relation.id.localeCompare(b.relation.id);
    });

    const normalizedStoryToCol = [];
    const normalizedColToCol = [];

    submittedItems.forEach((item, index) => {
      const normalized = {
        id: item.relation.id,
        index,
      };

      if (item.type === "story") {
        normalizedStoryToCol.push(normalized);
      } else {
        normalizedColToCol.push(normalized);
      }
    });

    // --------------------------------------------------
    // Remove relationships omitted from the submitted list
    // --------------------------------------------------

    const submittedStoryIds = new Set(
      normalizedStoryToCol.map((relation) => relation.id)
    );

    const submittedChildIds = new Set(
      normalizedColToCol.map((relation) => relation.id)
    );

    const storyIdsToDelete = existingCollection.storyIdList
      .filter((relation) => !submittedStoryIds.has(relation.id))
      .map((relation) => relation.id);

    const childIdsToDelete = existingCollection.childCollections
      .filter((relation) => !submittedChildIds.has(relation.id))
      .map((relation) => relation.id);

    // --------------------------------------------------
    // Persist changes
    // --------------------------------------------------
    // No $transaction here: this avoids relying on MongoDB
    // transaction support in the current Prisma setup.

    if (storyIdsToDelete.length) {
      await prisma.storyToCollection.deleteMany({
        where: {
          id: { in: storyIdsToDelete },
        },
      });
    }

    if (childIdsToDelete.length) {
      await prisma.collectionToCollection.deleteMany({
        where: {
          id: { in: childIdsToDelete },
        },
      });
    }

    await Promise.all([
      ...normalizedStoryToCol.map((relation) =>
        prisma.storyToCollection.update({
          where: { id: relation.id },
          data: { index: relation.index },
        })
      ),

      ...normalizedColToCol.map((relation) =>
        prisma.collectionToCollection.update({
          where: { id: relation.id },
          data: { index: relation.index },
        })
      ),
    ]);

    await prisma.collection.update({
      where: { id },
      data: { updated: new Date() },
    });

    const collection = await getCollectionById(id);

    return res.status(200).json({ collection });
  } catch (error) {
    console.error("PATCH Room content failed:", error);

    return res.status(500).json({
      error: error.message || "Unable to update Room contents.",
    });
  }
});

router.patch("/:id/details", authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const profileId = req.user?.profiles?.[0]?.id;

    if (!profileId) {
      return res.status(401).json({
        error: "Profile not found.",
      });
    }

    const existingCollection = await prisma.collection.findUnique({
      where: { id },
      include: { roles: true },
    });

    if (!existingCollection) {
      return res.status(404).json({
        error: "Collection not found.",
      });
    }

    if (!canEditCollection(existingCollection, profileId)) {
      return res.status(403).json({
        error: "You cannot edit this Room.",
      });
    }

    const {
      title,
      purpose,
      isPrivate,
      isOpenCollaboration,
      followersAre,
    } = req.body;

    const data = {};

    // ------------------------------------------
    // Validate Room details
    // ------------------------------------------

    if (title !== undefined) {
      if (typeof title !== "string" || !title.trim()) {
        return res.status(400).json({
          error: "Room title cannot be empty.",
        });
      }

      data.title = title.trim();
    }

    if (purpose !== undefined) {
      if (typeof purpose !== "string") {
        return res.status(400).json({
          error: "Purpose must be a string.",
        });
      }

      data.purpose = purpose.trim();
    }

    if (isPrivate !== undefined) {
      if (typeof isPrivate !== "boolean") {
        return res.status(400).json({
          error: "isPrivate must be a boolean.",
        });
      }

      data.isPrivate = isPrivate;
    }

    if (isOpenCollaboration !== undefined) {
      if (typeof isOpenCollaboration !== "boolean") {
        return res.status(400).json({
          error: "isOpenCollaboration must be a boolean.",
        });
      }

      data.isOpenCollaboration = isOpenCollaboration;
    }

    // ------------------------------------------
    // Validate follower role
    // ------------------------------------------

    if (followersAre !== undefined) {
      const validFollowerRoles = [
        "owner",
        "reader",
        "editor",
        "commenter",
        "writer",
      ];

      if (!validFollowerRoles.includes(followersAre)) {
        return res.status(400).json({
          error: "Invalid followersAre role.",
        });
      }

      data.followersAre = followersAre;
    }

    if (Object.keys(data).length === 0) {
      return res.status(400).json({
        error: "No Room details were provided.",
      });
    }

    data.updated = new Date();

    // ------------------------------------------
    // Persist Room details
    // ------------------------------------------

    const updatedCollection = await prisma.collection.update({
      where: { id },
      data,
    });

    // ------------------------------------------
    // Synchronize Algolia visibility and title
    // ------------------------------------------

    const wasPrivate = existingCollection.isPrivate;
    const isNowPrivate = updatedCollection.isPrivate;

    const titleChanged =
      data.title !== undefined &&
      data.title !== existingCollection.title;

    try {
      // Public -> Private:
      // Remove the Room from public search.
      if (!wasPrivate && isNowPrivate) {
        await client.deleteObject({
          indexName: indexNames.collection,
          objectID: updatedCollection.id,
        });
      }

      // Private -> Public:
      // Add the Room back to public search.
      else if (wasPrivate && !isNowPrivate) {
        await client.saveObject({
          indexName: indexNames.collection,
          body: {
            ...updatedCollection,
            objectID: updatedCollection.id,
          },
        });
      }

      // Public -> Public:
      // Update the title if it changed.
      else if (!isNowPrivate && titleChanged) {
        await client.partialUpdateObject({
          indexName: indexNames.collection,
          objectID: updatedCollection.id,
          attributesToUpdate: {
            title: updatedCollection.title,
          },
        });
      }
    } catch (indexError) {
      console.error(
        "Collection Algolia synchronization failed:",
        indexError
      );
    }

    // ------------------------------------------
    // Return hydrated Room
    // ------------------------------------------

    const collection = await getCollectionById(id);

    return res.status(200).json({
      collection,
    });
  } catch (error) {
    console.error("PATCH Room details failed:", error);

    return res.status(500).json({
      error: error.message || "Unable to update Room details.",
    });
  }
});



router.get(
  "/profile/protected",
  authMiddleware,
  async (req, res) => {
     
    try {
      const profile =
        await prisma.profile.findFirst({
          where: {
            userId: req.user.id,
          },
          select: {
            id: true,
          },
        });

      if (!profile) {
        return res.status(404).json({
          error: "Profile not found",
        });
      }

      const profileId = profile.id;


      // ------------------------------------------------------
      // Pagination
      // ------------------------------------------------------

      const parsedSkip =
        Number.parseInt(
          req.query.skip,
          10
        );

      const parsedTake =
        Number.parseInt(
          req.query.take,
          10
        );

      const skip =
        Number.isFinite(parsedSkip) &&
        parsedSkip >= 0
          ? parsedSkip
          : 0;

      const take =
        Number.isFinite(parsedTake) &&
        parsedTake > 0
          ? Math.min(parsedTake, 100)
          : 20;


      // ------------------------------------------------------
      // Query params
      // ------------------------------------------------------

      const {
        type,
        search = "",
        isWorkshop,
        scope,
      } = req.query;


      if (
        scope &&
        !["created", "member"].includes(
          scope
        )
      ) {
        return res.status(400).json({
          error:
            "scope must be either created or member",
        });
      }


      // ------------------------------------------------------
      // Find relevant Room IDs
      // ------------------------------------------------------

      let relevantCollectionIds = [];


      if (scope === "created") {
        const created =
          await prisma.collection.findMany({
            where: {
              profileId,
            },
            select: {
              id: true,
            },
          });

        relevantCollectionIds =
          created.map(
            (collection) =>
              collection.id
          );
      }


      else if (scope === "member") {
        const memberships =
          await prisma.roleToCollection.findMany({
            where: {
              profileId,
              approved: true,

              // The creator/current owner should
              // not also appear in "Rooms with
              // other people".
              role: {
                not: "owner",
              },

              collectionId: {
                not: null,
              },
            },

            select: {
              collectionId: true,
            },
          });

        relevantCollectionIds =
          memberships
            .map(
              (membership) =>
                membership.collectionId
            )
            .filter(Boolean);
      }


      else {
        const [
          created,
          memberships,
        ] = await Promise.all([
          prisma.collection.findMany({
            where: {
              profileId,
            },
            select: {
              id: true,
            },
          }),

          prisma.roleToCollection.findMany({
            where: {
              profileId,
              collectionId: {
                not: null,
              },
            },
            select: {
              collectionId: true,
            },
          }),
        ]);

        relevantCollectionIds = [
          ...created.map(
            (collection) =>
              collection.id
          ),

          ...memberships.map(
            (membership) =>
              membership.collectionId
          ),
        ].filter(Boolean);
      }


      relevantCollectionIds = [
        ...new Set(
          relevantCollectionIds
        ),
      ];
const allRelevantCollections = await prisma.collection.findMany({
  where: {
    id: { in: relevantCollectionIds },
  },
  select: {
    id: true,
    title: true,
    isWorkshop: true,
    profileId: true,
  },
});


      if (
        relevantCollectionIds.length === 0
      ) {
        return res.json({
          collections: [],
          skip,
          take,
          totalCount: 0,
          hasMore: false,
        });
      }


      // ------------------------------------------------------
      // Collection filtering
      // ------------------------------------------------------

      const collectionWhere = {
        id: {
          in: relevantCollectionIds,
        },
      };


      if (type) {
        collectionWhere.type = type;
      }


      if (isWorkshop !== undefined) {
        if (
          isWorkshop !== "true" &&
          isWorkshop !== "false"
        ) {
          return res.status(400).json({
            error:
              "isWorkshop must be true or false",
          });
        }

        collectionWhere.isWorkshop =
          isWorkshop === "true";
      }


      const normalizedSearch =
        typeof search === "string"
          ? search.trim()
          : "";


      if (normalizedSearch) {
        collectionWhere.OR = [
          {
            title: {
              contains:
                normalizedSearch,
              mode: "insensitive",
            },
          },

          {
            purpose: {
              contains:
                normalizedSearch,
              mode: "insensitive",
            },
          },
        ];
      }


      // ------------------------------------------------------
      // Get ordered IDs first
      // ------------------------------------------------------

      const filtered =
        await prisma.collection.findMany({
          where: collectionWhere,

          select: {
            id: true,
            updated: true,
          },

          orderBy: [
            {
              updated: "desc",
            },
            {
              id: "desc",
            },
          ],
        });


      const totalCount =
        filtered.length;

      const pagedIds =
        filtered
          .slice(
            skip,
            skip + take
          )
          .map(
            (collection) =>
              collection.id
          );


      if (pagedIds.length === 0) {
        return res.json({
          collections: [],
          skip,
          take,
          totalCount,
          hasMore:
            skip < totalCount,
        });
      }


      // ------------------------------------------------------
      // Load complete Rooms
      // ------------------------------------------------------

      const collections =
        await prisma.collection.findMany({
          where: {
            id: {
              in: pagedIds,
            },
          },

          include: {
            childCollections: {
              include: {
                childCollection: true,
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

            roles: {
              include: {
                profile: true,
              },
            },

            profile: true,
          },
        });


      // Prisma's `in` query does not guarantee
      // the requested order, so restore it.
      const byId = new Map(
        collections.map(
          (collection) => [
            collection.id,
            collection,
          ]
        )
      );


      const orderedCollections =
        pagedIds
          .map(
            (id) =>
              byId.get(id)
          )
          .filter(Boolean);


      return res.json({
        collections:
          orderedCollections,

        skip,
        take,
        totalCount,

        hasMore:
          skip + take <
          totalCount,
      });

    } catch (error) {
      console.error(
        "GET /profile/protected failed:",
        error
      );

      return res.status(500).json({
        error:
          "Failed to load Rooms.",
      });
    }
  }
);


    router.put("/:id",authMiddleware,async (req,res)=>{
        try{
     const {title,purpose,isPrivate,isOpenCollaboration}=req.body
        let data = await prisma.collection.update({
            where:{
                id:req.params.id
            },
            data:{
                title:title,
                purpose:purpose,
                isPrivate:isPrivate,
                isOpenCollaboration:isOpenCollaboration
            }
        })

client.partialUpdateObject({indexName:indexNames.collection,attributesToUpdate:{
 title:data.title
},
objectID:data.id
  // objectID:data.id,
 
})

      
      
  
    // })
        res.json({collection:data})
    }catch(error){
        res.status(error.status || 500).json({ error: error.message });
    }
    })
    router.get(
  "/recommendations/rooms",
  authMiddleware,
  async (req, res) => {
    try {
      // ------------------------------------------------------
      // Profile
      // ------------------------------------------------------

      const profile = req.user?.profiles?.[0];

      if (!profile?.id) {
        return res.status(404).json({
          error: "Profile not found.",
        });
      }

      const profileId = profile.id;

      // ------------------------------------------------------
      // Pagination
      // ------------------------------------------------------

      const parsedSkip = Number.parseInt(
        req.query.skip,
        10
      );

      const parsedTake = Number.parseInt(
        req.query.take,
        10
      );

      const skip =
        Number.isFinite(parsedSkip) && parsedSkip >= 0
          ? parsedSkip
          : 0;

      const take =
        Number.isFinite(parsedTake) && parsedTake > 0
          ? Math.min(parsedTake, 100)
          : 10;

      // ------------------------------------------------------
      // Find Rooms the profile already owns or has joined
      // ------------------------------------------------------

      const [ownedRooms, memberships] = await Promise.all([
        prisma.collection.findMany({
          where: { profileId },
          select: { id: true },
        }),

        prisma.roleToCollection.findMany({
          where: {
            profileId,
            collectionId: { not: null },
          },
          select: {
            collectionId: true,
          },
        }),
      ]);

      const excludedIds = new Set([
        ...ownedRooms.map((room) => room.id),
        ...memberships
          .map((membership) => membership.collectionId)
          .filter(Boolean),
      ]);

      // ------------------------------------------------------
      // Gather interests from the profile's existing Rooms
      // ------------------------------------------------------

      const joinedRoomIds = (
        await prisma.roleToCollection.findMany({
          where: {
            profileId,
            approved: true,
            role: { not: "owner" },
            collectionId: { not: null },
          },
          select: {
            collectionId: true,
          },
        })
      )
        .map((membership) => membership.collectionId)
        .filter(Boolean);

      const sourceRoomIds = [
        ...new Set([
          ...ownedRooms.map((room) => room.id),
          ...joinedRoomIds,
        ]),
      ];

      const sourceRooms = sourceRoomIds.length
        ? await prisma.collection.findMany({
            where: {
              id: { in: sourceRoomIds },
            },
            select: {
              hashtags: {
                select: {
                  hashtagId: true,
                },
              },
              storyIdList: {
                where: {
                  story: {
                    isPrivate: false,
                  },
                },
                select: {
                  story: {
                    select: {
                      hashtags: {
                        select: {
                          hashtagId: true,
                        },
                      },
                    },
                  },
                },
              },
            },
          })
        : [];

      const interestTagCounts = new Map();

      for (const room of sourceRooms) {
        for (const tag of room.hashtags ?? []) {
          if (!tag?.hashtagId) continue;

          interestTagCounts.set(
            tag.hashtagId,
            (interestTagCounts.get(tag.hashtagId) ?? 0) + 2
          );
        }

        for (const entry of room.storyIdList ?? []) {
          for (const tag of entry.story?.hashtags ?? []) {
            if (!tag?.hashtagId) continue;

            interestTagCounts.set(
              tag.hashtagId,
              (interestTagCounts.get(tag.hashtagId) ?? 0) + 1
            );
          }
        }
      }

      // ------------------------------------------------------
      // Find eligible public Rooms
      // ------------------------------------------------------

      const candidates = await prisma.collection.findMany({
        where: {
          isPrivate: false,
          isWorkshop: false,
          ...(excludedIds.size
            ? {
                id: {
                  notIn: [...excludedIds],
                },
              }
            : {}),
        },
        include: {
          profile: true,

          hashtags: {
            include: {
              hashtag: true,
            },
          },

          storyIdList: {
            where: {
              story: {
                isPrivate: false,
              },
            },
            include: {
              story: {
                include: {
                  author: true,
                  hashtags: {
                    include: {
                      hashtag: true,
                    },
                  },
                },
              },
            },
          },

          parentCollections: {
            include: {
              parentCollection: {
                select: {
                  id: true,
                },
              },
            },
          },

          childCollections: {
            where: {
              childCollection: {
                isPrivate: false,
              },
            },
            include: {
              childCollection: true,
            },
          },

          roles: {
            include: {
              profile: true,
            },
          },
        },
      });

      // ------------------------------------------------------
      // Rank: shared interests first, then activity and recency
      // ------------------------------------------------------

      const now = Date.now();

      const scoredRooms = candidates.map((room) => {
        let interestScore = 0;

        const seenTagIds = new Set();

        const addTagScore = (tagId) => {
          if (!tagId || seenTagIds.has(tagId)) return;

          seenTagIds.add(tagId);
          interestScore += interestTagCounts.get(tagId) ?? 0;
        };

        for (const tag of room.hashtags ?? []) {
          addTagScore(tag.hashtagId);
        }

        for (const entry of room.storyIdList ?? []) {
          for (const tag of entry.story?.hashtags ?? []) {
            addTagScore(tag.hashtagId);
          }
        }

        // More public writing means a more active Room.
        const activityScore = Math.log1p(
          (room.storyIdList ?? []).length
        );

        const updatedAt = new Date(
          room.updated ?? room.created ?? 0
        ).getTime();

        const ageInDays = Number.isFinite(updatedAt)
          ? Math.max(0, (now - updatedAt) / 86400000)
          : 365;

        // Smoothly reduce the recency signal as a Room ages.
        const recencyScore = 1 / (1 + ageInDays / 30);

        return {
          ...room,
          _recommendationScore:
            interestScore * 100 +
            activityScore * 2 +
            recencyScore,
        };
      });

      scoredRooms.sort((a, b) => {
        const scoreDifference =
          b._recommendationScore - a._recommendationScore;

        if (scoreDifference !== 0) {
          return scoreDifference;
        }

        const aDate = new Date(
          a.updated ?? a.created ?? 0
        ).getTime();

        const bDate = new Date(
          b.updated ?? b.created ?? 0
        ).getTime();

        if (aDate !== bDate) {
          return bDate - aDate;
        }

        return String(a.id).localeCompare(String(b.id));
      });

      // Remove the internal ranking field before returning results.
      const totalCount = scoredRooms.length;

      const collections = scoredRooms
        .slice(skip, skip + take)
        .map(({ _recommendationScore, ...room }) => room);

      return res.status(200).json({
        collections,
        skip,
        take,
        totalCount,
        hasMore: skip + collections.length < totalCount,
      });
    } catch (error) {
      console.error(
        "Error fetching Room recommendations:",
        error
      );

      return res.status(500).json({
        error: "Unable to load Room recommendations.",
      });
    }
  }
);
    router.post("/",authMiddleware,async (req,res)=>{
        const doc = req.body
        try{
        const {title,location,purpose,type,isPrivate,profileId,isOpenCollaboration}=doc
               let collectionType = type
        if(collectionType!="feedback"){
            collectionType="book"
        }
        if(location){
        let locale = await createLocation(location)
        const collection = await prisma.collection.create({data:{
            title:title,
            purpose:purpose,
            isPrivate:isPrivate,
            isOpenCollaboration:isOpenCollaboration,
            location:{
                connect:{
                    id:locale?locale.id:null,
                }},
            profile:{
                connect:{
                    id: profileId
                }
            }
            ,type: collectionType
        },
            include:{
    
                storyIdList:{
                    include:{story:{include:{author:true}}}  
                  },
                childCollections:true,
                roles:{
                 include:{
                     profile:true,
                 }
             },
             profile:true
             
                 
             }
        })
        client.saveObject({indexName:indexNames.collection,body:{
  objectID:collection.id,
  title:collection.title,
  type:collection.type
}})
        res.status(201).json({collection:collection})
    }else{
          const collection = await prisma.collection.create({data:{
            title:title,
            purpose:purpose,
            isPrivate:isPrivate,
            isOpenCollaboration:isOpenCollaboration,
            profile:{
                connect:{
                    id: profileId
                }
            }
            ,type: collectionType
        },
            include:{

                storyIdList:{
                    include:{story:{include:{author:true}}}  
                  },
                childCollections:true,
                roles:{
                 include:{
                     profile:true,
                 }
             },
             profile:true
             
                 
             }
        })
        res.status(201).json({collection:collection})
    }
        
    
    }catch(error){
        console.log(error)
        res.status(error.status || 500).json({ error: error.message });
    }
    })
    


    return router

}
async function getCollectionById(id) {
  // Fetch the collection with all relations
  
  const collection = await prisma.collection.findFirst({
    where: { id },
    include: {
    
storyIdList: {
  select: {
    id: true,
    storyId: true,
    collectionId: true,
    profileId: true,
    story: {
      include: {
        author: true
      }
    }
  }
}
,
      parentCollections: {
        include: {
          parentCollection: {
            select: { id: true, roles: true },
          },
        },
      },
      location:true,
      childCollections: {
        include: {
          parentCollection: true,
          childCollection: {
            include: {
              storyIdList: {
                include: {
                  story: { include: { author: true } },
                },
              },
            },
          },
        },
      },
      roles: {
        include: { profile: true },
      },
      profile: true,
    },
  });

  if (!collection) return null;

  // ✅ Filter out entries with missing story
  const orphanedEntries = collection.storyIdList.filter((s) => !s.story);

  // ✅ Delete them from the database
  if (orphanedEntries.length > 0) {
  //   const orphanIds = orphanedEntries.map((entry) => entry.id);
  //  await prisma.story.deleteMany({where:{id:{in:orphanIds}}})
   const orphanIds = orphanedEntries.map((entry) => entry.id);

await prisma.storyToCollection.deleteMany({
  where: {
    id: { in: orphanIds },
  },
});
    // Remove them from the local object as well
    collection.storyIdList = collection.storyIdList.filter((s) => s.story);
  }

  return collection;
}