const express = require('express');
const prisma = require("../db");
const router = express.Router()
const getStory = require('../utils/getstory');
const notifyUser = require('../utils/notifyUser');
const Paths = require('../utils/Paths');
const sendNotification = require('../utils/sendNotifications');

module.exports = function (authMiddleware){
    router.get("/collection/:id",authMiddleware,async(req,res)=>{
try{
          let roles= await prisma.roleToCollection.findMany({where:{
                collectionId:{
                    equals:req.params.id
                }
            },include:{
            collection:true,
            profile:true
            }})

            res.json({roles})
        }catch(error){
            res.json({error})
        }
    })
    router.get("/collection/:id/access", authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const currentProfile = req.user?.profiles?.[0];

    if (!currentProfile?.id) {
      return res.status(401).json({
        error: "Authentication required",
      });
    }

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
        roles: {
          where: {
            profileId: currentProfile.id,
          },
          select: {
            id: true,
            profileId: true,
            role: true,
            approved: true,
          },
        },
      },
    });

    if (!collection) {
      return res.status(404).json({
        error: "Collection not found",
      });
    }

    const { roles, ...collectionData } = collection;

    return res.json({
      collection: collectionData,
      role: roles?.[0] ?? null,
      isOwner: collection.profileId === currentProfile.id,
    });
  } catch (error) {
    console.error("Collection access lookup failed:", error);

    return res.status(500).json({
      error: "Unable to retrieve collection access",
    });
  }
});
      router.get("/story/:id",authMiddleware,async(req,res)=>{
try{
          let roles= await prisma.roleToStory.findMany({where:{
                storyId:{
                    equals:req.params.id
                }
            },include:{
            story:true,
            profile:true
            }})

            res.json({roles})
        }catch(error){
            res.json({error})
        }
    })

router.put("/collection", authMiddleware, async (req, res) => {
  try {
    const { roles = [], collectionId } = req.body;
    const actorProfileId = req.user?.profiles?.[0]?.id;

    if (!actorProfileId || !collectionId) {
      return res.status(400).json({
        error: "Collection ID is required.",
      });
    }

    const collection = await getCollectionById(collectionId);

    if (!collection) {
      return res.status(404).json({
        error: "Collection not found.",
      });
    }

    if (collection.profileId !== actorProfileId) {
      return res.status(403).json({
        error: "You cannot manage access to this collection.",
      });
    }

    const validRoles = ["reader", "editor", "commenter", "writer"];
    const createdRoles = [];

    const operations = roles.map(async (role) => {
      const profileId = role?.profile?.id;

      if (!profileId) return null;

      // Preserve the collection owner.
      if (profileId === actorProfileId || role.role === "owner") {
        return null;
      }

      // Remove access.
      if (role.role === "none") {
        await prisma.roleToCollection.deleteMany({
          where: {
            profileId,
            collectionId,
          },
        });

        return null;
      }

      if (!validRoles.includes(role.role)) {
        throw new Error("Invalid collection role.");
      }

      // Check whether this is a new assignment or pending request approval.
      const existing = await prisma.roleToCollection.findUnique({
        where: {
          profileId_collectionId: {
            profileId,
            collectionId,
          },
        },
      });

      // Owner assignments are always approved.
      const savedRole = await prisma.roleToCollection.upsert({
        where: {
          profileId_collectionId: {
            profileId,
            collectionId,
          },
        },
        update: {
          role: role.role,
          approved: true,
        },
        create: {
          profileId,
          collectionId,
          role: role.role,
          approved: true,
        },
        include: {
          profile: true,
          collection: true,
        },
      });

      // Notify new assignments and previously pending requests.
      if (!existing || !existing.approved) {
        createdRoles.push(savedRole);
      }

      return savedRole;
    });

    const newRoles = (await Promise.all(operations)).filter(Boolean);

    // Notify users newly granted access or approved.
    await Promise.all(
      createdRoles.map(async (createdRole) => {
        const title = "Collection Access";
        const body = `You've been added as ${createdRole.role} to "${collection.title}"`;
        const route = Paths.collection.createRoute(collectionId);

        await Promise.all([
          notifyUser({
            profileId: createdRole.profileId,
            type: "COLLECTION_ROLE_ADDED",
            title,
            body,
            entityId: collectionId,
            actorId: actorProfileId,
            route,
          }).catch((err) =>
            console.error(
              "[notifyUser] COLLECTION_ROLE_ADDED failed:",
              err
            )
          ),

          sendNotification(
            createdRole.profileId,
            title,
            body,
            {
              type: "COLLECTION_ROLE_ADDED",
              entityId: collectionId,
              actorId: actorProfileId,
              route,
            }
          ).catch((err) =>
            console.error(
              "[sendNotification] COLLECTION_ROLE_ADDED failed:",
              err
            )
          ),
        ]);
      })
    );

    const updatedCollection = await getCollectionById(collectionId);

    return res.json({
      collection: updatedCollection,
      roles: newRoles,
    });
  } catch (error) {
    console.error("PUT /collection roles error:", error);

    return res.status(500).json({
      error: error.message || "Unable to update collection access.",
    });
  }
});



router.put("/story", authMiddleware, async (req, res) => {
  try {
    const { roles = [], storyId } = req.body;
    const actorProfileId = req.user?.profiles?.[0]?.id;

    if (!actorProfileId || !storyId) {
      return res.status(400).json({
        error: "Story ID is required.",
      });
    }

    const story = await getStory(storyId);

    if (!story) {
      return res.status(404).json({
        error: "Story not found.",
      });
    }

    const storyOwnerId = story.authorId || story.author?.id;

    if (storyOwnerId !== actorProfileId) {
      return res.status(403).json({
        error: "You cannot manage access to this story.",
      });
    }

    const validRoles = ["reader", "editor", "commenter", "writer"];
    const createdRoles = [];

    const operations = roles.map(async (role) => {
      const profileId = role?.profile?.id;

      if (!profileId) return null;

      // Preserve the story owner.
      if (profileId === actorProfileId || role.role === "owner") {
        return null;
      }

      // Revoke access.
      if (role.role === "none") {
        await prisma.roleToStory.deleteMany({
          where: {
            profileId,
            storyId,
          },
        });

        return null;
      }

      if (!validRoles.includes(role.role)) {
        throw new Error("Invalid story role.");
      }

      // Check whether this is a new assignment or pending request approval.
      const existing = await prisma.roleToStory.findUnique({
        where: {
          profileId_storyId: {
            profileId,
            storyId,
          },
        },
      });

      // Owner assignments are always approved.
      const savedRole = await prisma.roleToStory.upsert({
        where: {
          profileId_storyId: {
            profileId,
            storyId,
          },
        },
        update: {
          role: role.role,
          approved: true,
        },
        create: {
          profileId,
          storyId,
          role: role.role,
          approved: true,
        },
        include: {
          profile: true,
          story: true,
        },
      });

      // Notify new assignments and previously pending requests.
      if (!existing || !existing.approved) {
        createdRoles.push(savedRole);
      }

      return savedRole;
    });

    const newRoles = (await Promise.all(operations)).filter(Boolean);

    // Notify users newly granted access or approved.
    await Promise.all(
      createdRoles.map(async (createdRole) => {
        const title = "Story Access";
        const body = `You've been added as ${createdRole.role} to "${story.title}"`;
        const route = Paths.page.createRoute(storyId);

        await Promise.all([
          notifyUser({
            profileId: createdRole.profileId,
            type: "STORY_ROLE_ADDED",
            title,
            body,
            entityId: storyId,
            actorId: actorProfileId,
            route,
          }).catch((err) =>
            console.error(
              "[notifyUser] STORY_ROLE_ADDED failed:",
              err
            )
          ),

          sendNotification(
            createdRole.profileId,
            title,
            body,
            {
              type: "STORY_ROLE_ADDED",
              entityId: storyId,
              actorId: actorProfileId,
              route,
            }
          ).catch((err) =>
            console.error(
              "[sendNotification] STORY_ROLE_ADDED failed:",
              err
            )
          ),
        ]);
      })
    );

    const updatedStory = await getStory(storyId);

    return res.json({
      roles: newRoles,
      story: updatedStory,
    });
  } catch (error) {
    console.error("PUT /story roles error:", error);

    return res.status(500).json({
      error: error.message || "Unable to update story access.",
    });
  }
});





router.post("/story", authMiddleware, async (req, res) => {
  try {
    const { type, profileId, storyId } = req.body;

    const actorProfileId = req.user?.profiles?.[0]?.id;

    if (!actorProfileId || !profileId || !storyId || !type) {
      return res.status(400).json({
        error: "Profile, story, and role are required.",
      });
    }

    if (!["reader", "editor", "commenter", "writer"].includes(type)) {
      return res.status(400).json({
        error: "Invalid story role.",
      });
    }

    const story = await getStory(storyId);

    if (!story) {
      return res.status(404).json({
        error: "Story not found.",
      });
    }

    const ownerProfileId = story.authorId || story.author?.id;
    const isOwner = actorProfileId === ownerProfileId;
    const isSelfRequest = actorProfileId === profileId;

    // Only the owner can assign roles to other people.
    // Non-owners can only request access for themselves.
    if (!isOwner && !isSelfRequest) {
      return res.status(403).json({
        error: "You cannot assign access to another profile.",
      });
    }

    const approved = isOwner;

    let role = await prisma.roleToStory.findUnique({
      where: {
        profileId_storyId: {
          profileId,
          storyId,
        },
      },
      include: {
        profile: true,
      },
    });

    let shouldNotify = false;
    let notificationType;
    let recipientProfileId;

    if (!role) {
      role = await prisma.roleToStory.create({
        data: {
          role: type,
          approved,
          profile: { connect: { id: profileId } },
          story: { connect: { id: storyId } },
        },
        include: {
          profile: true,
        },
      });

      shouldNotify = true;

      if (approved) {
        notificationType = "STORY_ROLE_ADDED";
        recipientProfileId = profileId;
      } else {
        notificationType = "STORY_ACCESS_REQUEST";
        recipientProfileId = ownerProfileId;
      }
    } else if (isOwner && !role.approved) {
      // Owner is approving an existing request.
      role = await prisma.roleToStory.update({
        where: {
          id: role.id,
        },
        data: {
          role: type,
          approved: true,
        },
        include: {
          profile: true,
        },
      });

      shouldNotify = true;
      notificationType = "STORY_ACCESS_APPROVED";
      recipientProfileId = profileId;
    } else if (!isOwner && !role.approved) {
      // Existing pending request. Allow the requester to update their requested role.
      role = await prisma.roleToStory.update({
        where: {
          id: role.id,
        },
        data: {
          role: type,
        },
        include: {
          profile: true,
        },
      });
    } else if (isOwner) {
      // Existing approved role. Owner can change the assigned role.
      role = await prisma.roleToStory.update({
        where: {
          id: role.id,
        },
        data: {
          role: type,
          approved: true,
        },
        include: {
          profile: true,
        },
      });
    }

    if (shouldNotify && recipientProfileId) {
      const title = "Story Access";
      const body = approved
        ? `You've been added as ${type} to "${story.title}"`
        : `Someone requested access to "${story.title}"`;

      const route = Paths.page.createRoute(storyId);

      await Promise.all([
        notifyUser({
          profileId: recipientProfileId,
          type: notificationType,
          title,
          body,
          entityId: storyId,
          actorId: actorProfileId,
          route,
        }).catch((err) =>
          console.error("[notifyUser] Story role notification failed:", err)
        ),

        sendNotification(
          recipientProfileId,
          title,
          body,
          {
            type: notificationType,
            entityId: storyId,
            actorId: actorProfileId,
            route,
          }
        ).catch((err) =>
          console.error("[sendNotification] Story role notification failed:", err)
        ),
      ]);
    }

    return res.json({ role, story });
  } catch (error) {
    console.error("[POST /role/story]", error);

    return res.status(500).json({
      error: error.message || "Unable to update story access.",
    });
  }
});


router.post("/collection", authMiddleware, async (req, res) => {
  try {
    const { type, profileId, collectionId } = req.body;

    const actorProfileId = req.user?.profiles?.[0]?.id;

    if (!actorProfileId || !profileId || !collectionId || !type) {
      return res.status(400).json({
        error: "Profile, collection, and role are required.",
      });
    }

    if (!["reader", "editor", "commenter", "writer"].includes(type)) {
      return res.status(400).json({
        error: "Invalid collection role.",
      });
    }

    const col = await getCollectionById(collectionId);

    if (!col) {
      return res.status(404).json({
        error: "Collection not found.",
      });
    }

    const ownerProfileId = col.profileId;
    const isOwner = actorProfileId === ownerProfileId;
    const isSelfRequest = actorProfileId === profileId;

    // Only the owner can assign roles to other people.
    // Non-owners can only request access for themselves.
    if (!isOwner && !isSelfRequest) {
      return res.status(403).json({
        error: "You cannot assign access to another profile.",
      });
    }

    const approved = isOwner;

    let role = await prisma.roleToCollection.findUnique({
      where: {
        profileId_collectionId: {
          profileId,
          collectionId,
        },
      },
      include: {
        profile: true,
        collection: true,
      },
    });

    let shouldNotify = false;
    let notificationType;
    let recipientProfileId;

    if (!role) {
      role = await prisma.roleToCollection.create({
        data: {
          role: type,
          approved,
          profile: { connect: { id: profileId } },
          collection: { connect: { id: collectionId } },
        },
        include: {
          profile: true,
          collection: true,
        },
      });

      shouldNotify = true;

      if (approved) {
        notificationType = "COLLECTION_ROLE_ADDED";
        recipientProfileId = profileId;
      } else {
        notificationType = "COLLECTION_ACCESS_REQUEST";
        recipientProfileId = ownerProfileId;
      }
    } else if (isOwner && !role.approved) {
      // Owner is approving an existing request.
      role = await prisma.roleToCollection.update({
        where: {
          id: role.id,
        },
        data: {
          role: type,
          approved: true,
        },
        include: {
          profile: true,
          collection: true,
        },
      });

      shouldNotify = true;
      notificationType = "COLLECTION_ACCESS_APPROVED";
      recipientProfileId = profileId;
    } else if (!isOwner && !role.approved) {
      // Existing pending request. Allow the requester to update their requested role.
      role = await prisma.roleToCollection.update({
        where: {
          id: role.id,
        },
        data: {
          role: type,
        },
        include: {
          profile: true,
          collection: true,
        },
      });
    } else if (isOwner) {
      // Existing approved role. Owner can change the assigned role.
      role = await prisma.roleToCollection.update({
        where: {
          id: role.id,
        },
        data: {
          role: type,
          approved: true,
        },
        include: {
          profile: true,
          collection: true,
        },
      });
    }

    if (shouldNotify && recipientProfileId) {
      const title = "Collection Access";
      const body = approved
        ? `You've been added as ${type} to "${col.title}"`
        : `Someone requested access to "${col.title}"`;

      const route = Paths.collection.createRoute(collectionId);

      await Promise.all([
        notifyUser({
          profileId: recipientProfileId,
          type: notificationType,
          title,
          body,
          entityId: collectionId,
          actorId: actorProfileId,
          route,
        }).catch((err) =>
          console.error("[notifyUser] Collection role notification failed:", err)
        ),

        sendNotification(
          recipientProfileId,
          title,
          body,
          {
            type: notificationType,
            entityId: collectionId,
            actorId: actorProfileId,
            route,
          }
        ).catch((err) =>
          console.error("[sendNotification] Collection role notification failed:", err)
        ),
      ]);
    }

    const updatedCollection = await getCollectionById(collectionId);

    return res.json({
      role,
      collection: updatedCollection,
    });
  } catch (error) {
    console.error("[POST /role/collection]", error);

    return res.status(500).json({
      error: error.message || "Unable to update collection access.",
    });
  }
});


router.delete("/collection/:id", authMiddleware, async (req, res) => {
  try {
    const actorProfileId = req.user?.profiles?.[0]?.id;
    const { id } = req.params;

    if (!actorProfileId) {
      return res.status(401).json({
        error: "Authentication required.",
      });
    }

    const role = await prisma.roleToCollection.findUnique({
      where: { id },
      include: {
        collection: {
          select: {
            id: true,
            profileId: true,
          },
        },
      },
    });

    if (!role) {
      return res.status(404).json({
        error: "Collection access request not found.",
      });
    }

    if (role.collection?.profileId !== actorProfileId) {
      return res.status(403).json({
        error: "You cannot manage access to this collection.",
      });
    }

    await prisma.roleToCollection.delete({
      where: { id },
    });

    return res.json({
      message: "Collection access removed.",
    });
  } catch (error) {
    console.error("[DELETE /role/collection/:id]", error);

    return res.status(500).json({
      error: error.message || "Unable to remove collection access.",
    });
  }
});

router.delete("/story/:id", authMiddleware, async (req, res) => {
  try {
    const actorProfileId = req.user?.profiles?.[0]?.id;
    const { id } = req.params;

    if (!actorProfileId) {
      return res.status(401).json({
        error: "Authentication required.",
      });
    }

    const role = await prisma.roleToStory.findUnique({
      where: { id },
      include: {
        story: {
          select: {
            id: true,
            authorId: true,
          },
        },
      },
    });

    if (!role) {
      return res.status(404).json({
        error: "Story access request not found.",
      });
    }

    if (role.story?.authorId !== actorProfileId) {
      return res.status(403).json({
        error: "You cannot manage access to this story.",
      });
    }

    await prisma.roleToStory.delete({
      where: { id },
    });

    return res.json({
      message: "Story access removed.",
    });
  } catch (error) {
    console.error("[DELETE /role/story/:id]", error);

    return res.status(500).json({
      error: error.message || "Unable to remove story access.",
    });
  }
});

//     router.delete("/collection/:id",authMiddleware,async(req,res)=>{
     
// try{
//        let data = await prisma.roleToCollection.delete({where:{id:req.params.id},include:{
//     profile:true,
//     collection:true}
//        })
//         res.json({message:"Deleted Successfully"})

// }catch(err){
    
//     res.status(409).json({error:err})
// }
//     })
    // router.delete("/story/:id",authMiddleware,async(req,res)=>{
    //     try{

    //      await prisma.roleToStory.delete({where:{id:req.params.id}})
  
    //       res.json({message:"Deleted Succesfully"})
    //     }catch(err){
    //         res.status(409).json({error:err})
    //     }
    //   })
      router.patch("/collection/:id",authMiddleware,async(req,res)=>{
     
        try{
               await prisma.roleToCollection.update({where:{id:req.params.id},data:{
               role:req.body.role
               }})
                let collection = await prisma.collection.findFirst({where:{
                    id:{
                        equals:req.params.id
                    }
                },include:{
                    roles:true,
                    storyIdList:true,
                    childCollections:true,
                    
                }})
                let col = await getCollectionById(req.params.id)
                res.json({collection:col})
        
        }catch(err){
            res.status(409).json({error:err})
        }
            })
        router.patch("/story/:id",authMiddleware,async(req,res)=>{
     
                try{
                       await prisma.roleToStory.update({where:{id:req.params.id},data:{
                       role:req.body.role
                       }})
                
                        res.json({message:"Success"})
                
                }catch(err){
                    res.status(409).json({error:err})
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
        include: {
          story: { include: { author: true } },
        },
      },
      parentCollections: {
        include: {
          parentCollection: {
            select: { id: true, roles: true },
          },
        },
      },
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
    const orphanIds = orphanedEntries.map((entry) => entry.id);
   await prisma.story.deleteMany({where:{id:{in:orphanIds}}})
   
    // Remove them from the local object as well
    collection.storyIdList = collection.storyIdList.filter((s) => s.story);
  }

  return collection;
}
