// const express = require('express');
// const prisma = require("../db");
// const notifyUser = require('../utils/notifyUser');

// const Paths = require('../utils/Paths');
// const sendNotification = require('../utils/sendNotifications');



// const router = express.Router()

// module.exports = function (authMiddleware){



//         router.post("/",authMiddleware,async(req,res)=>{

//             const {follower,following}=req.body

// try{

//        const follow = await prisma.follow.create({data:{
//             followingId:following.id,
//             followerId:follower.id},include:{
//                 follower:true,
//                 following:{
//                     include:{
//                         followers:true,     
//                     }
//                 }
//             }})


//       const title = "New follower";
//       const body  = `${follower.username ?? "Someone"} started following you`;
//       const route = Paths.profile.createRoute(follower.id); // ← fixed to match router pattern

//       await Promise.all([
//         notifyUser({
//           profileId: follow.followingId,
//           type:      "FOLLOW",
//           title,
//           body,
//           entityId:  follower.id,
//           actorId:   follower.id,
//           route,
//         }),
//         sendNotification(follow.followingId, title, body, {
//           type:     "FOLLOW",
//           entityId: follower.id,
//           actorId:  follower.id,
//           route,
//         }).catch((err) =>
//           console.error("[sendNotification] FOLLOW failed:", err)
//         ),
//       ]);
//        res.json({follow}) 

// }catch(error){
//   console.log(error)
// return res.status(500).json({
//   error: error.message || "Unable to create follow.",
// });
// }

//         })
// router.delete("/:id",authMiddleware,async(req,res)=>{

//             const id = req.params.id

// try{
//       let follow = await prisma.follow.findFirst({where:{
//             id:{equals:id}
//         }})
//        if(follow){await prisma.follow.delete({where:{
//         id:id
//        }})

//     }
//     let followed = await prisma.profile.findFirst({where:{
//         id: {equals:follow.followingId}
//        },include:{
//         followers:true
//        }})

//        let profile = await prisma.profile.findFirst({where:{
//         id: {equals:req.user.profiles[0].id}
//        },include:{
//         followers:true
//        }})
    
//        res.json({profile,followed}) 

// }catch(error){
//    console.log(error)
// return res.status(500).json({
//   error: error.message || "Unable to create follow.",
// });
// }

//         })

// return router

// }

const express = require("express");
const prisma = require("../db");
const notifyUser = require("../utils/notifyUser");
const Paths = require("../utils/Paths");
const sendNotification = require("../utils/sendNotifications");

const router = express.Router();

module.exports = function (authMiddleware) {
  const getCurrentProfileId = (req) => req.user?.profiles?.[0]?.id;

  async function notifyFollow(follow) {
    const follower = follow.follower;
    const title = "New follower";
    const body = `${follower.username ?? "Someone"} started following you`;
    const route = Paths.profile.createRoute(follower.id);
await Promise.allSettled([
  notifyUser({
    profileId: follow.followingId,
    type: "FOLLOW",
    title,
    body,
    entityId: follower.id,
    actorId: follower.id,
    route,
  }),
  sendNotification(follow.followingId, title, body, {
    type: "FOLLOW",
    entityId: follower.id,
    actorId: follower.id,
    route,
  }),
]);
    // await Promise.all([
    //   notifyUser({
    //     profileId: follow.followingId,
    //     type: "FOLLOW",
    //     title,
    //     body,
    //     entityId: follower.id,
    //     actorId: follower.id,
    //     route,
    //   }),
    //   sendNotification(follow.followingId, title, body, {
    //     type: "FOLLOW",
    //     entityId: follower.id,
    //     actorId: follower.id,
    //     route,
    //   }).catch((err) => {
    //     console.error("[sendNotification] FOLLOW failed:", err);
    //   }),
    // ]);
  }

  // Create a follow or follow request.
  router.post("/", authMiddleware, async (req, res) => {
    try {
      const followerId = getCurrentProfileId();
      const followingId = req.body?.following?.id;

      if (!followerId || !followingId) {
        return res.status(400).json({
          error: "Follower and following profiles are required.",
        });
      }

      if (followerId === followingId) {
        return res.status(400).json({
          error: "You cannot follow your own profile.",
        });
      }

      const followingProfile = await prisma.profile.findUnique({
        where: { id: followingId },
        select: {
          id: true,
          isPrivate: true,
        },
      });

      if (!followingProfile) {
        return res.status(404).json({
          error: "Profile not found.",
        });
      }

      const existingFollow = await prisma.follow.findFirst({
        where: {
          followerId,
          followingId,
        },
      });

      if (existingFollow) {
        return res.status(409).json({
          error: "A follow or follow request already exists.",
          follow: existingFollow,
        });
      }

      const follow = await prisma.follow.create({
        data: {
          followerId,
          followingId,
          approved: !followingProfile.isPrivate,
        },
        include: {
          follower: true,
          following: {
            include: {
              followers: true,
            },
          },
        },
      });

      // Only notify the profile owner of an approved follow.
      if (follow.approved) {
        await notifyFollow(follow);
      }

      return res.json({ follow });
    } catch (error) {
      console.error("[POST /follow]", error);

      return res.status(500).json({
        error: error.message || "Unable to create follow.",
      });
    }
  });

  // Approve a pending follow request.
  router.patch("/:id/approve", authMiddleware, async (req, res) => {
    try {
      const currentProfileId = getCurrentProfileId();
      const { id } = req.params;

      if (!currentProfileId) {
        return res.status(401).json({
          error: "Authenticated profile not found.",
        });
      }

      const follow = await prisma.follow.findUnique({
        where: { id },
        include: {
          follower: true,
          following: {
            include: {
              followers: true,
            },
          },
        },
      });

      if (!follow) {
        return res.status(404).json({
          error: "Follow request not found.",
        });
      }

      // Only the profile receiving the request can approve it.
      if (follow.followingId !== currentProfileId) {
        return res.status(403).json({
          error: "You cannot approve this follow request.",
        });
      }

      if (follow.approved) {
        return res.json({ follow });
      }

      const updatedFollow = await prisma.follow.update({
        where: { id },
        data: { approved: true },
        include: {
          follower: true,
          following: {
            include: {
              followers: true,
            },
          },
        },
      });

      await notifyFollow(updatedFollow);

      return res.json({ follow: updatedFollow });
    } catch (error) {
      console.error("[PATCH /follow/:id/approve]", error);

      return res.status(500).json({
        error: error.message || "Unable to approve follow request.",
      });
    }
  });

  // Unfollow or decline a pending follow request.
  router.delete("/:id", authMiddleware, async (req, res) => {
    try {
      const currentProfileId = getCurrentProfileId();
      const { id } = req.params;

      if (!currentProfileId) {
        return res.status(401).json({
          error: "Authenticated profile not found.",
        });
      }

      const follow = await prisma.follow.findUnique({
        where: { id },
      });

      if (!follow) {
        return res.status(404).json({
          error: "Follow not found.",
        });
      }

      // Only the follower or the profile receiving the request
      // may remove this relationship.
      const canDelete =
        follow.followerId === currentProfileId ||
        follow.followingId === currentProfileId;

      if (!canDelete) {
        return res.status(403).json({
          error: "You cannot remove this follow.",
        });
      }

      await prisma.follow.delete({
        where: { id },
      });

      const [profile, followed] = await Promise.all([
        prisma.profile.findUnique({
          where: { id: currentProfileId },
          include: { followers: true },
        }),
        prisma.profile.findUnique({
          where: {
            id:
              follow.followerId === currentProfileId
                ? follow.followingId
                : follow.followerId,
          },
          include: { followers: true },
        }),
      ]);

      return res.json({
        profile,
        followed,
        follow,
      });
    } catch (error) {
      console.error("[DELETE /follow/:id]", error);

      return res.status(500).json({
        error: error.message || "Unable to delete follow.",
      });
    }
  });

  return router;
};
