const express = require('express');
const router = express.Router()
const prisma = require("../db");
const bcrypt = require("bcryptjs")
const jwt = require('jsonwebtoken');
const newsletterWelcomeTemplate = require("../html/newsletterWelcome")
const applicationConfirmationTemplate = require("../html/applicationConfirmationTemplate")
const createApprovalToken = require("../utils/createApprovalToken");
const approvalTemplate = require("../html/approvalTemplate");
const admin = require("../google/firebaseAdmin");

const feedbackTemplate = require('../html/feedbackTemplate');
const applyTemplate = require('../html/applyTemplate');
const { Resend } = require('resend');
const forgotPasswordTemplate = require('../html/forgotPasswordTemplate');
const recievedReferralTemplate = require('../html/recievedReferralTemplate');
const verifyAppleIdentityToken = require("../utils/verifyAppleIdentityToken");
const adminNotificationTemplate = require("../html/adminNotifcationTemplate")
const crypto = require("crypto");

const { verifyGoogleIdToken } = require('../utils/ verifyGoogleIdToken');
const createNewProfileForUser = require("../utils/createNewProfileForUser");
const { SPRINT_SLOTS } = require('../cron/sprint');
const requireModerator = require('../middleware/requireModeration');
const profileSetUpTemplate = require('../html/profileSetUpTemplate');
const deleteProfile = require('../utils/deleteProfile');
const { requestAccountDeletion, cancelAccountDeletion } = require('./requestAccountDeletion');
const { isReservedUsername, normalizeUsername } = require('../utils/normalizeUsername');
const associateDeviceToken = require('../utils/assoicateDeviceToken');

// const isReservedUsername = require('../utils/normalizeUsername');
// const deleteProfile = require('../utils/deleteProfile');

 const CURRENT_TERMS_VERSION = "2026-07-01";
module.exports = function (authMiddleware){
     const authMod = [authMiddleware, requireModerator];
  const resend = new Resend(process.env.RESEND_API_KEY);
  async function notifyExistingProfilesOfNewMember(newProfile, newUserId) {
  try {
    if (!newProfile?.id || !newUserId) return;

    // Notify every existing profile, but never notify the new member
    // or another profile belonging to the same user.
    const existingProfiles = await prisma.profile.findMany({
      where: {
        userId: { not: newUserId },
      },
      select: {
        id: true,
      },
    });

    if (!existingProfiles.length) return;

    const title = "A new member joined Plumbum";
    const body = `Welcome @${newProfile.username || "our new member"} to the community.`;

    const results = await Promise.allSettled(
      existingProfiles.map((profile) =>
        sendNotification(profile.id, title, body, {
          type: "new_member",
          actorId: newProfile.id,
          entityId: newProfile.id,
          route: "/notifications",
        })
      )
    );

    const failed = results.filter(
      (result) => result.status === "rejected"
    ).length;

    console.log(
      `[new-member] ${existingProfiles.length - failed} profile notifications completed; ${failed} failed.`
    );
  } catch (error) {
    // A notification failure must never undo profile creation.
    console.error("[new-member] Notification error:", error);
  }
}
    router.get("/user",authMiddleware,async(req,res)=>{
      
      res.json({user:req.user})
    })
 
    router.put("/subscription",async(req,res)=>{
      try{
     
      const {frequency,token}=req.body
     
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      const {userId}=decoded
   
      if(frequency==0){
        const user = await prisma.user.update({where:{
          id:userId},data:{
           emailFrequency:0
          }})
          res.json({user,message:"Successfuly Unsubscribed"})
      }else{
        let user = await prisma.user.update({where:{
          id:userId
        },data:{
          emailFrequency:frequency
        }})
        res.json({user,message:"Successfully Updated Prefences"})
      }
   
    }catch(error){
      console.log({error})
      res.json({error})
    }
    })
  
  
  
   

  router.post('/generate-referral', authMiddleware, async (req, res) => {
  const userId = req.user.id;

  try {
    const DAILY_LIMIT = 5;

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    // count referrals created today
    const referralsToday = await prisma.referral.count({
      where: {
        createdById: userId,
        createdAt: { gte: today }
      }
    });

    if (referralsToday >= DAILY_LIMIT) {
      const latestReferral = await prisma.referral.findFirst({
        where: { createdById: userId },
        orderBy: { createdAt: "desc" }
      });

      if (!latestReferral) {
        return res.status(400).json({ message: "No referral exists yet" });
      }

      const token = jwt.sign(
        { referralId: latestReferral.id },
        process.env.JWT_SECRET
      );

      return res.json({
        referralToken: token,
     referralLink: `${process.env.DOMAIN}/use-referral?token=${encodeURIComponent(token)}`,
        message: "Daily limit reached"
      });
    }

    // create referral
    const referral = await prisma.referral.create({
      data: {
        createdBy: {
          connect: { id: userId }
        }
      }
    });

    const token = jwt.sign(
      { referralId: referral.id },
      process.env.JWT_SECRET
    );

    return res.json({
      referralToken: token,
      referralLink: `${process.env.DOMAIN}/register?token=${token}`,
      referral
    });

  } catch (error) {
    console.error(error);
    return res.status(500).json({
      message: "Error generating referral link"
    });
  }
});



router.post("/invite", authMiddleware, async (req, res) => {
  const { email, name } = req.body;

  try {
    if (!email || !name) {
      return res.status(400).json({ message: "Missing email or name" });
    }

    const normalizedEmail = email.toLowerCase();

    const userId = req.user.id;
console.log(req.user)
    // 1. Create referral (or reuse existing one)
    const referral = await prisma.referral.create({
      data: {
        createdBy: {
          connect: { id: userId }
        }
      }
    });

    // 2. Generate token
    const token = jwt.sign(
      { referralId: referral.id },
      process.env.JWT_SECRET
    );

    // 3. Send referral link (NOT user creation)
    const mailOptions = recievedReferralTemplate(
      normalizedEmail,
      name,
      token
    );

    const response = await resend.emails.send(mailOptions);

    if (!response || response.error) {
      return res.status(500).json({
        message: "Email failed to send",
        error: response?.error
      });
    }

    return res.json({
      message: "Referral sent successfully",
      referralId: referral.id
    });

  } catch (error) {
    console.error(error);
    return res.status(500).json({
      message: "Something went wrong"
    });
  }
});



router.post("/reset-password",async(req,res)=>{
      
      try{
        const { token,password} = req.body
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      const hashedPassword = await bcrypt.hash(password, 10)
     const user = await prisma.user.update({where:{
       id:decoded.id
    },data:{
        verified:true,
        password:hashedPassword
    },include:{
      profiles:true
    }})
    res.json({profile:user.profiles[0]})
  }catch(error){
   

  if (error.name === "TokenExpiredError") {
    return res.status(401).json({ message: "This reset link has expired. Please request a new one." });
  }
  if (error.name === "JsonWebTokenError") {
    return res.status(401).json({ message: "Invalid reset link." });
  }
  return res.status(500).json({ message: "Unable to reset password. Please try again." });

  }
    })
  
    router.get("/unsubscribe",async (req,res)=>{
      try{
      const {token}= req.query
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      const {userId}=decoded
      const user = await prisma.user.update({where:{
        id:userId
     },data:{
        emailFrequency:0
     },include:{
    
     }})
     let params = new URLSearchParams({unsubscribe:"true",token})
     res.redirect(process.env.DOMAIN+"/subscribe?"+params.toString())
      }catch(error){
        res.json({error})
      }
    })

    router.post("/newsletter/apply",async (req,res)=>{
   
      const {
          email,
      } = req.body

  try{
      const user = await prisma.user.update({where:{
        email:email
        
      },data:{
        subscription:"basic"
      }})
      
          let mailOptions = applyTemplate(user,req.body,false)
          let response =  await resend.emails.send(mailOptions)
          let applyWelcome = newsletterWelcomeTemplate(user)
          let welcomeRes =  await resend.emails.send(applyWelcome)
          if(response.data){
          const params = new URLSearchParams({
            applicantId:user.id,
            action:"approve",
            email,
            newsletter:true,
          });
          let parms = `/auth/review?`+params.toString()
        
          res.status(201).json({path:parms,user,message:'Applied Successfully!'});
        }else{
          throw response.error
        }
             
         } catch (error) {
  if (error.code === "P2025") {
    return res.status(404).json({ message: "No account found with that email." });
  }
  if (error.code === "P2002") {
    return res.status(409).json({ message: "You're already subscribed." });
  }
  return res.status(500).json({ message: "Unable to subscribe. Please try again." });
}

  })
router.post("/forgot-password", async (req, res) => {
  const { email } = req.body
  try {
    let user = await prisma.user.findFirstOrThrow({
      where: { email: { equals: email } },
      include: { profiles: true }
    })

    let mailOptions = forgotPasswordTemplate(user)

    try {
      await resend.emails.send(mailOptions)
    } catch (emailErr) {
      console.error("Email send failed:", emailErr)
      // Still return the vague message so you don't leak whether the account exists
    }

    return res.status(200).json({ message: "If there is an account you will receive an email" })

  } catch (err) {
    return res.status(409).json({ message: "If there is an account you will receive an email" })
  }

})
// backend route
router.post('/accept-terms', authMiddleware, async (req, res) => {
 
  res.json({ ok: true });
});

router.get("/review", async (req, res) => {
  let applicantId;
  let approvalWasNew = false;

  try {
    const {
      applicantId: requestedApplicantId,
      action,
      email,
    } = req.query;

    applicantId = requestedApplicantId;

    if (action !== "approve" || !applicantId || !email) {
      return res.status(400).json({
        code: "INVALID_REVIEW_REQUEST",
        message: "Invalid approval request.",
      });
    }

    const existingUser = await prisma.user.findUnique({
      where: { id: applicantId },
    });

    if (!existingUser) {
      return res.status(404).json({
        code: "APPLICANT_NOT_FOUND",
        message: "Applicant not found.",
      });
    }

    if (
      !existingUser.email ||
      existingUser.email.trim().toLowerCase() !==
        String(email).trim().toLowerCase()
    ) {
      return res.status(400).json({
        code: "EMAIL_MISMATCH",
        message: "Invalid approval request.",
      });
    }

    // Allow a new approval or a retry for an already approved user.
    if (
      !["SUBMITTED", "APPROVED"].includes(
        existingUser.applicationStatus
      )
    ) {
      return res.status(409).json({
        code: "APPLICATION_NOT_SUBMITTED",
        message: "This application is not ready for approval.",
      });
    }

    let user = existingUser;

    // Only change the application status if this is a new approval
    // or the existing approval needs its verification status repaired.
    if (
      existingUser.applicationStatus !== "APPROVED" ||
      !existingUser.verified
    ) {
      approvalWasNew =
        existingUser.applicationStatus === "SUBMITTED";

      user = await prisma.user.update({
        where: { id: applicantId },
        data: {
          applicationStatus: "APPROVED",
          subscription: "basic",
          verified: true,
        },
      });
    }

    try {
      // Generate one token for both email and push.
      const registrationToken = createApprovalToken(user);

      // Send or resend the approval email.
      const mailOptions = approvalTemplate(
        user,
        registrationToken
      );

      const response = await resend.emails.send(mailOptions);

      if (response?.error) {
        throw response.error;
      }

      // Send the approval notification to registered native devices.
      try {
        const devices = await prisma.deviceToken.findMany({
          where: {
            userId: user.id,
            platform: {
              in: ["ios", "android"],
            },
          },
          select: {
            token: true,
          },
        });

        if (devices.length > 0) {
          const result = await admin.messaging().sendEachForMulticast({
            tokens: devices.map((device) => device.token),

            notification: {
              title: "Your Plumbum application is approved!",
              body: "You're in. Tap to complete your sign-up and create your profile.",
            },

            data: {
              type: "onboarding_reminder",
              stage: "profile",
              route: `/signup?token=${encodeURIComponent(
                registrationToken
              )}`,
            },
          });

          console.log(
            `[approval] Push notifications: ${result.successCount} sent, ${result.failureCount} failed.`
          );
        }
      } catch (pushError) {
        // Push failure does not undo approval or email delivery.
        console.error("APPROVAL PUSH ERROR:", pushError);
      }

      return res.status(200).json({
        code: "APPROVAL_SUCCESS",
        message: "User approved successfully.",
      });

    } catch (emailError) {
      console.error("APPROVAL EMAIL ERROR:", emailError);

      // Roll back only when this request newly approved the user.
      // Never revoke an earlier approval because a retry email failed.
      if (approvalWasNew) {
        try {
          await prisma.user.update({
            where: { id: applicantId },
            data: {
              applicationStatus: "SUBMITTED",
              verified: false,
            },
          });
        } catch (rollbackError) {
          console.error(
            "APPROVAL ROLLBACK ERROR:",
            rollbackError
          );
        }
      }

      return res.status(500).json({
        code: "APPROVAL_EMAIL_FAILED",
        message:
          "The approval email could not be sent. Please retry the approval email.",
      });
    }

  } catch (error) {
    console.error("APPLICATION REVIEW ERROR:", error);

    if (error?.code === "P2025") {
      return res.status(404).json({
        code: "APPLICANT_NOT_FOUND",
        message: "Applicant not found.",
      });
    }

    return res.status(500).json({
      code: "APPLICATION_REVIEW_ERROR",
      message:
        "We couldn't complete the approval. Please try again.",
    });
  }
});




router.post("/cancel", authMiddleware, async (req, res) => {
  try {
    const userId = req.user.id;

    const result = await cancelAccountDeletion(userId);

    return res.status(200).json({
      message: result.cancelled
        ? "Account deletion cancelled."
        : "No pending account deletion.",
      cancelled: result.cancelled,
    });
  } catch (err) {
    console.error("Account deletion cancellation failed:", err);

    return res.status(409).json({
      error: err.message || "Unable to cancel account deletion.",
    });
  }
});
router.delete("/", authMiddleware, async (req, res) => {
  try {
    const userId = req.user.id;

    const result = await requestAccountDeletion(userId);

    return res.status(200).json({
      message: "Account deletion scheduled.",
      deletionRequestedAt: result.deletionRequestedAt,
      deletionScheduledFor: result.deletionScheduledFor,
      alreadyPending: result.alreadyPending,
    });
  } catch (err) {
    console.error("Account deletion request failed:", err);

    return res.status(409).json({
      error: err.message || "Unable to request account deletion.",
    });
  }
});

router.post('/use-referral', async (req, res) => {
const {
  token,
  email,
  password,
  username,
  profilePicture,
  selfStatement,
  isPrivate,
  writingSprintSlots = [],
} = req.body;

const validWritingTimeSlots = [
  "morning",
  "midday",
  "afternoon",
  "evening",
  "night",
];

const sanitizedSlots = Array.isArray(writingSprintSlots)
  ? [...new Set(
      writingSprintSlots.filter((slot) =>
        validWritingTimeSlots.includes(slot)
      )
    )]
  : [];
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const { referralId } = decoded;

    const referral = await prisma.referral.findUnique({
      where: { id: referralId }
    });

    if (!referral) {
      return res.status(400).json({ message: 'Invalid referral link' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    // 1. Find or create user (idempotent-safe pattern)
    let newUser = await prisma.user.findFirst({
      where: { email: email.toLowerCase() },
      include: { profiles: true }
    });

    if (!newUser) {
      newUser = await prisma.user.create({
        data: {
          email: email.toLowerCase(),
          password: hashedPassword,
          referredById: referral.createdById,
            verified:true,

  applicationStatus:"APPROVED",
        },
        include: { profiles: true }
      });
    }

    // 2. HARD GUARD: enforce maxUses (NO race-safe counter needed here)
    const currentUses = await prisma.referralUse.count({
      where: { referralId }
    });

    if (currentUses >= referral.maxUses) {
      return res.status(403).json({ message: 'Referral limit reached' });
    }

    // 3. INSERT FIRST (this is the Mongo-safe lock)
    try {
      await prisma.referralUse.create({
        data: {
          referralId,
          userId: newUser.id
        }
      });
    } catch (err) {
      // duplicate prevention (RACE CONDITION SAFETY)
     if (err.code === "P2002") {
  const target = err.meta?.target;

  if (
    Array.isArray(target) &&
    target.some((field) =>
      String(field).toLowerCase().includes("username")
    )
  ) {
    return res.status(409).json({
      code: "USERNAME_TAKEN",
      message: "That username is already taken.",
    });
  }

  return res.status(409).json({
    code: "DUPLICATE_RECORD",
    message: "This registration conflicts with an existing record.",
  });
}
      throw err;
    }

    // 4. Only AFTER successful referral use → create profile.
if (newUser.profiles.length === 0) {
  const profile = await createNewProfileForUser({
    username,
    profilePicture,
    selfStatement,
    isPrivate,
    userId: newUser.id,
    writingSprintSlots: sanitizedSlots,
  });

  if (!profile?.id) {
    throw new Error("Profile creation did not return a valid profile.");
  }
// Notify existing members. Do not make registration wait for push delivery.
if (process.env.NODE_ENV === "production") {
  void notifyExistingProfilesOfNewMember(profile, newUser.id);
}
  const authToken = jwt.sign(
    {
      userId: newUser.id,
      profileId: profile.id,
    },
    process.env.JWT_SECRET
  );

  return res.json({
    firstTime: true,
    token: authToken,
    profile,
  });
}

return res.json({
  message: "User already exists. Please login.",
});


 }  catch (error) {
  console.error("USE REFERRAL ERROR:", {
    message: error.message,
    code: error.code,
    name: error.name,
    stack: error.stack,
    meta: error.meta,
  });

  if (error.name === "TokenExpiredError") {
    return res.status(401).json({
      message: "This invite link has expired.",
    });
  }

  if (error.name === "JsonWebTokenError") {
    return res.status(401).json({
      message: "This invite link is invalid.",
    });
  }

  if (error.code === "P2002") {
    return res.status(409).json({
      message: "This invite has already been used.",
    });
  }

  return res.status(400).json({
    message: "Unable to process invite. Please request a new link.",
  });
 }
});
// router.post("/apply", async (req, res) => {
//   const body = req.body || {};

//   const {
//     email,
//     igHandle,
//     fullName,

//     /* Current application fields */
//     writingNow,
//     writingBarriers,
//     writingBarriersOther,

//     sharingReasons,
//     sharingReasonsOther,

//     sharingWays,
//     sharingWaysOther,

//     sharingOutcomes,
//     sharingOutcomesOther,

//     sharingStory,
//     plumbumHope,
//     howFindOut,

//     /* Legacy fields */
//     whyApply,
//     communityNeeds,
//     writingOutcome,
//     events,
//     selectedEvents,
//     otherEvent,
//     eventPain,

//     /* Native device token */
//     deviceToken,
//   } = body;

//   let user = null;

//   try {
//     const cleanEmail =
//       email &&
//       typeof email === "string" &&
//       email.trim()
//         ? email.trim().toLowerCase()
//         : null;

//     const cleanDeviceToken =
//       typeof deviceToken === "string" && deviceToken.trim()
//         ? deviceToken.trim()
//         : null;

//     /*
//      * Create the applicant.
//      *
//      * New users begin as:
//      * status = PENDING
//      * applicationStatus = PENDING
//      */
//     user = await prisma.user.create({
//       data: {
//         email: cleanEmail,
//         preferredName: fullName,
//         applicationStatus: "PENDING",
//       },
//     });

//     /*
//      * Pass the complete application payload to the email
//      * template. The template handles normalization,
//      * rendering, and legacy compatibility.
//      */
//     const applicationBody = {
//       /* Current */
//       email: cleanEmail,
//       igHandle,
//       fullName,

//       writingNow,
//       writingBarriers,
//       writingBarriersOther,

//       sharingReasons,
//       sharingReasonsOther,

//       sharingWays,
//       sharingWaysOther,

//       sharingOutcomes,
//       sharingOutcomesOther,

//       sharingStory,
//       plumbumHope,
//       howFindOut,

//       /* Legacy */
//       whyApply,
//       communityNeeds,
//       writingOutcome,
//       events,
//       selectedEvents,
//       otherEvent,
//       eventPain,
//     };

//     const mailOptions = applyTemplate(
//       user,
//       applicationBody
//     );

//     const confirmationTemplate =
//       applicationConfirmationTemplate(user);

//     /*
//      * Send applicant confirmation.
//      */
//     const confirmRes = await resend.emails.send(
//       confirmationTemplate
//     );

//     if (confirmRes?.error) {
//       console.error(
//         "CONFIRM EMAIL ERROR:",
//         confirmRes.error
//       );

//       await prisma.user.update({
//         where: {
//           id: user.id,
//         },
//         data: {
//           applicationStatus: "EMAIL_FAILED",
//         },
//       });

//       throw new Error(
//         "Unable to send application confirmation email."
//       );
//     }

//     /*
//      * Send application to Plumbum.
//      */
//     const applyRes = await resend.emails.send(mailOptions);

//     if (applyRes?.error) {
//       console.error(
//         "APPLY EMAIL ERROR:",
//         applyRes.error
//       );

//       await prisma.user.update({
//         where: {
//           id: user.id,
//         },
//         data: {
//           applicationStatus: "EMAIL_FAILED",
//         },
//       });

//       throw new Error(
//         "Unable to send application notification email."
//       );
//     }

//     /*
//      * Both emails succeeded.
//      *
//      * The application is now officially submitted.
//      */
//     user = await prisma.user.update({
//       where: {
//         id: user.id,
//       },
//       data: {
//         applicationStatus: "SUBMITTED",
//       },
//     });

//     /*
//      * Associate the native device with this applicant.
//      *
//      * This is deliberately separate from application
//      * submission. If association fails, the application
//      * must still succeed.
//      *
//      * Only claim an unassociated device or a device
//      * already associated with this same user.
//      */
 

// if (cleanDeviceToken ) {
//   try {
//     const device = await prisma.deviceToken.upsert({
//       where: {
//         token: cleanDeviceToken,
//       },
//       create: {
//         token: cleanDeviceToken,
//         platform: cleanPlatform,
//         userId: freshUser.id,
//         profileId: profile.id,
//       },
//       update: {
//         platform: cleanPlatform, 
//         userId: freshUser.id,
//         profileId: profile.id,
//       },
//     });

//     console.log("[SESSION PUSH] Associated:", {
//       deviceId: device.id,
//       userId: device.userId,
//       profileId: device.profileId,
//       platform: device.platform,
//     });
//   } catch (error) {
//     console.error("[SESSION PUSH] Association failed:", error);
//   }
// } else {
//   console.log("[SESSION PUSH] Skipped: token or platform missing");
// }
 
//     /*
//      * Review / approval link.
//      */
//     const params = new URLSearchParams({
//       applicantId: user.id,
//       action: "approve",
//       email: user.email || "",
//     });

//     const path =
//       `/auth/review?${params.toString()}`;

//     return res.status(201).json({
//       path,
//       user,
//       message: "Applied Successfully!",
//     });
//   } catch (error) {
//     console.error("APPLICATION ERROR:", error);

//     /*
//      * If this request created a user and something failed,
//      * remove that incomplete application.
//      */
//     if (user?.id) {
//       try {
//         await prisma.user.delete({
//           where: {
//             id: user.id,
//           },
//         });

//         console.log(
//           `Deleted incomplete application user: ${user.id}`
//         );
//       } catch (deleteError) {
//         console.error(
//           "FAILED TO DELETE INCOMPLETE USER:",
//           deleteError
//         );
//       }
//     }

//     /*
//      * Prisma unique constraint.
//      */
//     if (
//       error?.code === "P2002" &&
//       error?.meta?.target === "User_email_key"
//     ) {
//       return res.status(409).json({
//         code: "APPLICATION_ALREADY_EXISTS",
//         message:
//           "We already have an application from this email.",
//       });
//     }

//     /*
//      * Prisma record-not-found.
//      */
//     if (error?.code === "P2025") {
//       return res.status(404).json({
//         code: "APPLICATION_NOT_FOUND",
//         message:
//           "We couldn't complete your application. Please try again.",
//       });
//     }

//     /*
//      * Anything else.
//      */
//     return res.status(500).json({
//       code: "APPLICATION_ERROR",
//       message:
//         "We couldn't submit your application right now. Please try again.",
//     });
//   }
// });
router.post("/apply", async (req, res) => {
  const body = req.body || {};

  const {
    email,
    igHandle,
    fullName,

    // Current application fields
    writingNow,
    writingBarriers,
    writingBarriersOther,

    sharingReasons,
    sharingReasonsOther,

    sharingWays,
    sharingWaysOther,

    sharingOutcomes,
    sharingOutcomesOther,

    sharingStory,
    plumbumHope,
    howFindOut,

    // Legacy fields
    whyApply,
    communityNeeds,
    writingOutcome,
    events,
    selectedEvents,
    otherEvent,
    eventPain,

    // Optional native push fields
    deviceToken,
    platform,
  } = body;

  let user = null;

  try {
    const cleanEmail =
      typeof email === "string" && email.trim()
        ? email.trim().toLowerCase()
        : null;

    // 1. Create the applicant first.
    user = await prisma.user.create({
      data: {
        email: cleanEmail,
        preferredName: fullName,
        applicationStatus: "PENDING",
      },
    });

    // 2. Build the existing application email payload.
    const applicationBody = {
      email: cleanEmail,
      igHandle,
      fullName,

      writingNow,
      writingBarriers,
      writingBarriersOther,

      sharingReasons,
      sharingReasonsOther,

      sharingWays,
      sharingWaysOther,

      sharingOutcomes,
      sharingOutcomesOther,

      sharingStory,
      plumbumHope,
      howFindOut,

      // Legacy compatibility
      whyApply,
      communityNeeds,
      writingOutcome,
      events,
      selectedEvents,
      otherEvent,
      eventPain,
    };

    const mailOptions = applyTemplate(user, applicationBody);
    const confirmationTemplate =
      applicationConfirmationTemplate(user);

    // 3. Send applicant confirmation.
    const confirmRes = await resend.emails.send(
      confirmationTemplate
    );

    if (confirmRes?.error) {
      console.error("CONFIRM EMAIL ERROR:", confirmRes.error);

      await prisma.user.update({
        where: { id: user.id },
        data: { applicationStatus: "EMAIL_FAILED" },
      });

      return res.status(502).json({
        code: "APPLICATION_EMAIL_FAILED",
        message: "Your account was created, but we couldn't send the confirmation email. Please contact us.",
        user,
      });
    }

    // 4. Send the application to Plumbum.
    const applyRes = await resend.emails.send(mailOptions);

    if (applyRes?.error) {
      console.error("APPLY EMAIL ERROR:", applyRes.error);

      await prisma.user.update({
        where: { id: user.id },
        data: { applicationStatus: "EMAIL_FAILED" },
      });

      return res.status(502).json({
        code: "APPLICATION_EMAIL_FAILED",
        message: "Your account was created, but we couldn't deliver your application email. Please contact us.",
        user,
      });
    }

    // 5. Both emails succeeded. Mark application submitted.
    user = await prisma.user.update({
      where: { id: user.id },
      data: { applicationStatus: "SUBMITTED" },
    });

    // 6. Optional push association. Never blocks application.
    await associateDeviceToken({
      token: deviceToken,
      platform,
      userId: user.id,
      profileId: null,
    });

    // 7. Return the existing review link and response.
    const params = new URLSearchParams({
      applicantId: user.id,
      action: "approve",
      email: user.email || "",
    });

    const path = `/auth/review?${params.toString()}`;

    return res.status(201).json({
      path,
      user,
      message: "Applied Successfully!",
    });
  } catch (error) {
    console.error("APPLICATION ERROR:", error);

    // Do not delete a user who was successfully created.
    if (user?.id) {
      try {
        await prisma.user.update({
          where: { id: user.id },
          data: { applicationStatus: "EMAIL_FAILED" },
        });
      } catch (updateError) {
        console.error(
          "FAILED TO UPDATE APPLICATION STATUS:",
          updateError
        );
      }
    }

    if (
      error?.code === "P2002" &&
      error?.meta?.target === "User_email_key"
    ) {
      return res.status(409).json({
        code: "APPLICATION_ALREADY_EXISTS",
        message: "We already have an application from this email.",
      });
    }

    if (error?.code === "P2025") {
      return res.status(404).json({
        code: "APPLICATION_NOT_FOUND",
        message: "We couldn't complete your application. Please try again.",
      });
    }

    return res.status(500).json({
      code: "APPLICATION_ERROR",
      message: "We couldn't submit your application right now. Please try again.",
      ...(user?.id ? { userId: user.id } : {}),
    });
  }
});
router.post("/session", async (req, res) => {
  const {
    email,
    password,
    identityToken,
    idToken,

    // Optional push fields
    deviceToken,
    platform,
  } = req.body || {};

  try {
    let user = null;
    let lookupEmail = email;

    // ==========================================
    // GOOGLE LOGIN
    // ==========================================
    if (idToken) {
      const googleUser = await verifyGoogleIdToken(idToken);

      if (!googleUser?.sub || !googleUser?.email) {
        return res.status(401).json({
          message: "Invalid Google token.",
        });
      }

      lookupEmail = googleUser.email;

      user = await prisma.user.findFirst({
        where: { uId: googleUser.sub },
        include: {
          profiles: { select: { id: true } },
        },
      });

      if (!user) {
        user = await prisma.user.findFirst({
          where: { email: googleUser.email },
          include: {
            profiles: { select: { id: true } },
          },
        });

        if (user && !user.uId) {
          user = await prisma.user.update({
            where: { id: user.id },
            data: { uId: googleUser.sub },
            include: {
              profiles: { select: { id: true } },
            },
          });
        }
      }

      if (!user) {
        return res.status(404).json({
          message: "No account found for this Google ID. Please apply first.",
        });
      }
    }

    // ==========================================
    // APPLE LOGIN
    // ==========================================
    else if (identityToken) {
      let appleUser;

      try {
        appleUser = await verifyAppleIdentityToken(identityToken);
      } catch (error) {
        console.error(
          "APPLE TOKEN VERIFICATION FAILED:",
          error.message
        );

        return res.status(401).json({
          message: `Apple token verification failed: ${error.message}`,
        });
      }

      if (!appleUser?.sub) {
        return res.status(401).json({
          message: "Invalid Apple token.",
        });
      }

      user = await prisma.user.findFirst({
        where: { uId: appleUser.sub },
        include: {
          profiles: { select: { id: true } },
        },
      });

      if (!user && appleUser.email) {
        user = await prisma.user.findFirst({
          where: { email: appleUser.email },
          include: {
            profiles: { select: { id: true } },
          },
        });

        if (user && !user.uId) {
          user = await prisma.user.update({
            where: { id: user.id },
            data: { uId: appleUser.sub },
            include: {
              profiles: { select: { id: true } },
            },
          });
        }
      }

      if (!user) {
        return res.status(404).json({
          message: "No account found for this Apple ID. Please apply first.",
        });
      }
    }

    // ==========================================
    // EMAIL / PASSWORD LOGIN
    // ==========================================
    if (!user && lookupEmail) {
      user = await prisma.user.findFirst({
        where: { email: lookupEmail },
        include: {
          profiles: { select: { id: true } },
        },
      });
    }

    if (password) {
      if (!user) {
        return res.status(404).json({
          message: "No account found with that email.",
        });
      }

      if (!user.password) {
        return res.status(409).json({
          message: "This account uses Google or Apple login.",
        });
      }

      const valid = bcrypt.compareSync(password, user.password);

      if (!valid) {
        return res.status(401).json({
          message: "Incorrect password.",
        });
      }
    }

    // ==========================================
    // FINAL AUTHENTICATION GUARDS
    // ==========================================
    if (!user?.id) {
      return res.status(404).json({
        message: "No account found. Please apply first.",
      });
    }

    if (!user.profiles?.length) {
      return res.status(403).json({
        message: "Account found but no profile exists. Please complete registration.",
      });
    }

    // ==========================================
    // UPDATE ACTIVITY
    // ==========================================
    await prisma.profile.updateMany({
      where: { userId: user.id },
      data: {
        lastActive: new Date(),
        isActive: true,
      },
    });

    const freshUser = await prisma.user.update({
      where: { id: user.id },
      data: { lastLogin: new Date() },
      include: {
        profiles: { select: { id: true } },
      },
    });

    const profileId = freshUser?.profiles?.[0]?.id;

    if (!profileId) {
      return res.status(403).json({
        message: "Profile missing. Please contact support.",
      });
    }

    // ==========================================
    // LOAD PROFILE
    // ==========================================
    const profile = await prisma.profile.findUnique({
      where: { id: profileId },
      include: {
        user: {
          select: {
            lastLogin: true,
          },
        },

        location: true,

        hashtag: {
          include: {
            hashtag: true,
          },
        },

        profileToCollections: {
          include: {
            collection: {
              include: {
                storyIdList: {
                  select: {
                    id: true,
                    storyId: true,
                    story: {
                      select: {
                        id: true,
                        type: true,
                        title: true,
                        data: true,
                        description: true,
                      },
                    },
                  },
                },

                childCollections: {
                  select: {
                    childCollection: {
                      select: {
                        id: true,
                        type: true,
                        title: true,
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

    if (!profile) {
      return res.status(403).json({
        message: "Profile could not be loaded.",
      });
    }

    // ==========================================
    // OPTIONAL DEVICE ASSOCIATION
    // Never blocks login.
    // ==========================================
    await associateDeviceToken({
      token: deviceToken,
      platform,
      userId: freshUser.id,
      profileId: profile.id,
    });

    // ==========================================
    // TERMS + SESSION TOKEN
    // ==========================================
    const termsCurrent =
      freshUser.termsVersion === CURRENT_TERMS_VERSION;

    const token = jwt.sign(
      {
        userId: freshUser.id,
        profileId: profile.id,
      },
      process.env.JWT_SECRET
    );

    return res.json({
      token,
      profile,
      termsCurrent,
    });
  } catch (error) {
    console.error("SESSION ERROR:", error);

    if (error.name === "TokenExpiredError") {
      return res.status(401).json({
        message: "Session expired. Please log in again.",
      });
    }

    if (error.name === "JsonWebTokenError") {
      return res.status(401).json({
        message: "Invalid token.",
      });
    }

    return res.status(500).json({
      message: "Unable to log in. Please try again.",
    });
  }
});
// router.post("/session", async (req, res) => {
// const {
//   email,
//   password,
//   identityToken,
//   idToken,
//   deviceToken,
//   platform,
// } = req.body;

//   try {
//     let user = null;
//     let lookupEmail = email;

//     // =====================================================
//     // 🔵 GOOGLE LOGIN
//     // =====================================================
//     if (idToken) {
//       const googleUser = await verifyGoogleIdToken(idToken);

//       if (!googleUser?.sub || !googleUser?.email) {
//         return res.status(401).json({ message: "Invalid Google token." });
//       }

//       lookupEmail = googleUser.email;

//       user = await prisma.user.findFirst({
//         where: { uId: googleUser.sub },
//         include: { profiles: { select: { id: true } } },
//       });

//       if (!user) {
//         user = await prisma.user.findFirst({
//           where: { email: googleUser.email },
//           include: { profiles: { select: { id: true } } },
//         });

//         if (user && !user.uId) {
//           user = await prisma.user.update({
//             where: { id: user.id },
//             data: { uId: googleUser.sub },
//             include: { profiles: { select: { id: true } } },
//           });
//         }
//       }

//       if (!user) {
//         return res.status(404).json({ message: "No account found for this Google ID. Please apply first." });
//       }
//     }

// else if (identityToken) {
//   console.log('🍎 APPLE LOGIN ATTEMPT');
//   console.log('identityToken (first 30):', identityToken?.slice(0, 30));

//   let appleUser;
//   try {
//     appleUser = await verifyAppleIdentityToken(identityToken);

//   } catch (e) {
//     console.error('❌ verifyAppleIdentityToken FAILED:', e.message);
//     return res.status(401).json({ message: `Apple token verification failed: ${e.message}` });
//   }

//   if (!appleUser?.sub) {
//     console.error('❌ No sub in appleUser');
//     return res.status(401).json({ message: "Invalid Apple token." });
//   }

//   user = await prisma.user.findFirst({
//     where: { uId: appleUser.sub },
//     include: { profiles: { select: { id: true } } },
//   });
//   console.log('sub lookup result:', user ? `found user ${user.id}` : 'no user found');

//   if (!user && appleUser.email) {
//     console.log('trying email fallback:', appleUser.email);
//     user = await prisma.user.findFirst({
//       where: { email: appleUser.email },
//       include: { profiles: { select: { id: true } } },
//     });
//     console.log('email lookup result:', user ? `found user ${user.id}` : 'no user found');

//     if (user && !user.uId) {
//       console.log('stamping sub onto user:', user.id);
//       user = await prisma.user.update({
//         where: { id: user.id },
//         data: { uId: appleUser.sub },
//         include: { profiles: { select: { id: true } } },
//       });
//     }
//   }

//   if (!user) {
//     console.error('❌ No user found for sub:', appleUser.sub, 'email:', appleUser.email);
//     return res.status(404).json({ message: "No account found for this Apple ID. Please apply first." });
//   }
// }
//     // =====================================================
//     // 📧 EMAIL/PASSWORD LOGIN
//     // =====================================================
//     if (!user && lookupEmail) {
//       user = await prisma.user.findFirst({
//         where: { email: lookupEmail },
//         include: { profiles: { select: { id: true } } },
//       });
//     }

//     // =====================================================
//     // 🔐 PASSWORD CHECK
//     // =====================================================
//     if (password) {
//       if (!user) {
//         return res.status(404).json({ message: "No account found with that email." });
//       }

//       if (!user.password) {
//         return res.status(409).json({ message: "This account uses Google or Apple login." });
//       }

//       const valid = bcrypt.compareSync(password, user.password);
//       if (!valid) {
//         return res.status(401).json({ message: "Incorrect password." });
//       }
//     }

//     // =====================================================
//     // 🚫 FINAL GUARDS
//     // =====================================================
//     if (!user?.id) {
//       return res.status(404).json({ message: "No account found. Please apply first." });
//     }

 

//     if (!user.profiles?.length) {
//       return res.status(403).json({ message: "Account found but no profile exists. Please complete registration." });
//     }

//     // =====================================================
//     // 🟢 UPDATE ACTIVITY
//     // =====================================================
//     await prisma.profile.updateMany({
//       where: { userId: user.id },
//       data: { lastActive: new Date(), isActive: true },
//     });

//     const freshUser = await prisma.user.update({
//       where: { id: user.id },
//       data: { lastLogin: new Date() },
//       include: { profiles: { select: { id: true } } },
//     });

//     const profileId = freshUser?.profiles?.[0]?.id;

//     if (!profileId) {
//       return res.status(403).json({ message: "Profile missing. Please contact support." });
//     }
// const profile = await prisma.profile.findUnique({
//   where: {
//     id: profileId
//   },
//   include: {
//     user: {
//       select: {
//         lastLogin: true
//       }
//     },

//     location: true,

//     hashtag: {
//       include: {
//         hashtag: true
//       }
//     },

//     profileToCollections: {
//       include: {
//         collection: {
//           include: {
//             storyIdList: {
//               select: {
//                 id: true,
//                 storyId: true,
//                 story: {
//                   select: {
//                     id: true,
//                     type: true,
//                     title: true,
//                     data: true,
//                     description: true
//                   }
//                 }
//               }
//             },

//             childCollections: {
//               select: {
//                 childCollection: {
//                   select: {
//                     id: true,
//                     type: true,
//                     title: true
//                   }
//                 }
//               }
//             }
//           }
//         }
//       }
//     }
//   }
// });

//     if (!profile) {
//       return res.status(403).json({ message: "Profile could not be loaded." });
//     }

// // =====================================================
// // 📱 ASSOCIATE DEVICE TOKEN
// // =====================================================
// const cleanDeviceToken =
//   typeof deviceToken === "string" ? deviceToken.trim() : "";

// const cleanPlatform = ["ios", "android"].includes(platform)
//   ? platform
//   : null;

// if (cleanDeviceToken && cleanPlatform) {
//   try {
//     await prisma.deviceToken.upsert({
//       where: {
//         token: cleanDeviceToken,
//       },
//       create: {
//         token: cleanDeviceToken,
//         platform: cleanPlatform,
//         userId: freshUser.id,
//         profileId: profile.id,
//       },
//       update: {
//         platform: cleanPlatform,
//         userId: freshUser.id,
//         profileId: profile.id,
//       },
//     });

//     console.log("[SESSION] Device token associated:", {
//       userId: freshUser.id,
//       profileId: profile.id,
//       platform: cleanPlatform,
//     });
//   } catch (associationError) {
//     // Device association must never prevent login.
//     console.error(
//       "[SESSION] Device token association failed:",
//       associationError.message
//     );
//   }
// } else {
//   console.log("[SESSION] No valid device token supplied:", {
//     hasDeviceToken: Boolean(cleanDeviceToken),
//     platform,
//   });
// }
//     const termsCurrent = freshUser.termsVersion === CURRENT_TERMS_VERSION;

//     const token = jwt.sign(
//       { userId: freshUser.id, profileId: profile.id },
//       process.env.JWT_SECRET
//     );
//  return res.json({ token, profile, termsCurrent });
//   } catch (error) {
//     console.error("SESSION ERROR:", error);

//     if (error.name === "TokenExpiredError") {
//       return res.status(401).json({ message: "Session expired. Please log in again." });
//     }
//     if (error.name === "JsonWebTokenError") {
//       return res.status(401).json({ message: "Invalid token." });
//     }

//     return res.status(500).json({ message: "Unable to log in. Please try again." });
//   }
// });

router.post("/resend-profile-setup", async (req, res) => {
  try {
    const email = req.body?.email?.trim().toLowerCase();

    if (!email) {
      return res.status(400).json({
        message: "Please provide your email address.",
        code: "EMAIL_REQUIRED",
      });
    }

    const user = await prisma.user.findUnique({
      where: { email },
      include: {
        profiles: true,
      },
    });

    // Do not disclose whether an email belongs to an
    // approved applicant or an existing account.
    const successResponse = {
      message:
        "If your application is approved and profile setup is still pending, a new setup email will be sent.",
    };

    if (
      !user ||
      user.applicationStatus !== "APPROVED" ||
      !user.verified ||
      user.profiles?.length > 0
    ) {
      return res.status(200).json(successResponse);
    }

    const emailTemplate = profileSetUpTemplate(user);

    const { data, error } = await resend.emails.send(
      emailTemplate
    );

    if (error) {
      console.error(
        "Profile setup email failed:",
        error
      );

      return res.status(500).json({
        message: "Unable to send your profile setup email. Please try again.",
        code: "EMAIL_SEND_FAILED",
      });
    }

    console.log(
      "Profile setup email sent:",
      data?.id
    );

    return res.status(200).json(successResponse);

  } catch (error) {
    console.error(
      "Resend profile setup error:",
      error
    );

    return res.status(500).json({
      message: "Unable to resend your profile setup email.",
      code: "PROFILE_SETUP_RESEND_FAILED",
    });
  }
});

router.post("/reports", authMiddleware, async (req, res) => {
  const { contentType, contentId, reportedProfileId, reason, reasonDetails } = req.body;

  if (!contentType || !contentId || !reportedProfileId || !reason) {
    return res.status(400).json({ error: new Error("Missing required report fields") });
  }

 

  try {
    const report = await prisma.report.create({
      data: {
        reporterProfileId: req.user.profiles[0].id,
        reportedProfileId,
        contentType,
        contentId,
        reason,
        reasonDetails: reasonDetails?.trim() || null,
      },
    });
        const reportedProfile = await prisma.profile.findUnique({
      where: { id: reportedProfileId },
      select: { username: true },
    });
  resend.emails.send(
      adminNotificationTemplate({
        type: "report",
        reporterUsername: req.user.profiles[0].username,
        reportedUsername: reportedProfile?.username ?? "unknown",
        reason,
        reasonDetails,
        contentType,
        contentId,
      })
    ).catch((err) => console.error("Report notification email failed:", err));

    res.json({ report });
  } catch (error) {
    console.log(error);
    res.status(409).json({ error });
  }
});


router.post("/blocks", authMiddleware, async (req, res) => {
  const { blockedProfileId, reason } = req.body;
  if (!blockedProfileId) {
    return res.status(400).json({ error: "blockedProfileId is required" });
  }
  const blockerProfileId = req.user.profiles[0].id;
  if (blockedProfileId === blockerProfileId) {
    return res.status(400).json({ error: "You can't block yourself" });
  }

  try {
    const existing = await prisma.block.findUnique({
      where: {
        blockerProfileId_blockedProfileId: { blockerProfileId, blockedProfileId },
      },
    });

    if (existing) {
      return res.json({ block: existing });
    }

    const block = await prisma.block.create({
      data: { blockerProfileId, blockedProfileId, reason },
    });

    await prisma.report.create({
      data: {
        reporterProfileId: blockerProfileId,
        reportedProfileId: blockedProfileId,
        contentType: "profile_block",
        contentId: blockedProfileId,
        reason: reason || "User blocked via block action",
      },
    });

    const [blockerProfile, blockedProfile] = await Promise.all([
      prisma.profile.findUnique({ where: { id: blockerProfileId }, select: { username: true } }),
      prisma.profile.findUnique({ where: { id: blockedProfileId }, select: { username: true } }),
    ]);

    resend.emails.send(
      adminNotificationTemplate({
        type: "block",
        reporterUsername: blockerProfile?.username ?? "unknown",
        reportedUsername: blockedProfile?.username ?? "unknown",
        reason,
      })
    ).catch((err) => console.error("Block notification email failed:", err));

    console.log(`🚫 Block: profile ${blockerProfileId} blocked ${blockedProfileId}`);
    res.json({ block });
  } catch (error) {
    console.log("POST BLOCKS XL ", error);
    res.status(500).json({ error: "Failed to block user" });
  }
});

router.get(
  "/blocked",
  authMiddleware,
  async (req, res) => {
    try {
      const userId = req.user.id; // from your auth middleware

      const user = await User.findById(userId)
        .select("blockedUserIds")
        .lean();

      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      // If you want full profiles of blocked users, join/populate here.
      // Example if you store only IDs:
      const blockedUserIds = user.blockedUserIds || [];

      // Optional: populate basic info if you have a Profile model
      // const blockedProfiles = await Profile.find({ userId: { $in: blockedUserIds } })
      //   .select("userId username profilePic")
      //   .lean();

      res.json({ blockedUserIds });
      // or: res.json({ blocked: blockedProfiles });
    } catch (err) {
      console.error("Error fetching blocked list:", err);
      res.status(500).json({ error: "Failed to fetch blocked list" });
    }
  }
);
// server/routes/blocks.js (or wherever your /auth/blocks route is)
// GET /auth/admin/blocks
router.get("/admin/blocks", authMod, async (req, res) => {
  try {
    const blocks = await prisma.block.findMany({
      orderBy: { createdAt: "desc" },
      include: {
        blockerProfile: { select: { username: true } },
        blockedProfile: { select: { username: true } },
      },
    });

    const events = blocks.map((b) => ({
      id: b.id,
      blockerProfileId: b.blockerProfileId,
      blockedProfileId: b.blockedProfileId,
      blockerUsername: b.blockerProfile.username,
      blockedUsername: b.blockedProfile.username,
      reason: b.reason,
      createdAt: b.createdAt,
      acknowledged: b.acknowledged,
    }));

    res.json({ events });
  } catch (error) {
    console.error("Error fetching block events:", error);
    res.status(500).json({ error: "Failed to fetch block events" });
  }
});

// POST /auth/admin/blocks/acknowledge
router.post("/admin/blocks/acknowledge", authMod, async (req, res) => {
  try {
    const { eventId } = req.body;
    if (!eventId) {
      return res.status(400).json({ error: "eventId is required" });
    }

    const updated = await prisma.block.update({
      where: { id: eventId },
      data: { acknowledged: true, acknowledgedAt: new Date() },
    });

    res.json({ ok: true, id: updated.id });
  } catch (error) {
    console.error("Error acknowledging block event:", error);
    res.status(500).json({ error: "Failed to acknowledge block event" });
  }
});
router.get("/blocks", authMiddleware, async (req, res) => {
  try {
    const blockerProfileId = req.user.profiles[0].id;

    // Get blocked IDs
    const blocks = await prisma.block.findMany({
      where: { blockerProfileId },
      select: { blockedProfileId: true },
    });

    const blockedProfileIds = blocks.map((b) => b.blockedProfileId);

    // Fetch profile info for each blocked profile
    const blockedProfiles = await prisma.profile.findMany({
      where: {
        id: { in: blockedProfileIds },
      },
      select: {
        id: true,
        username: true,
        profilePic: true,
      },
    });

    console.log(
      `User ${blockerProfileId} has blocked profiles:`,
      blockedProfiles
    );

    res.json({
      blockedProfiles, // [{ id, username, profilePic }, ...]
    });
  } catch (error) {
    console.error(error);
    res.status(409).json({ error });
  }
});


router.delete("/blocks/:blockedProfileId", authMiddleware, async (req, res) => {
  try {
    await prisma.block.delete({
      where: {
        blockerProfileId_blockedProfileId: {
          blockerProfileId: req.user.profiles[0].id,
          blockedProfileId: req.params.blockedProfileId,
        },
      },
    });
    res.json({ ok: true });
  } catch (error) {
    console.log(error);
    res.status(409).json({ error });
  }
});

// routes/moderationAdmin.js


router.get("/admin/reports", authMod, async (req, res) => {
  try {
    const reports = await prisma.report.findMany({
      where: { status: "pending" },
      include: { reportedProfile: { select: { username: true } } },
      orderBy: { createdAt: "asc" },
    });

    const grouped = {};
    for (const r of reports) {
      if (!grouped[r.reportedProfileId]) {
        grouped[r.reportedProfileId] = {
          reportedProfileId: r.reportedProfileId,
          username: r.reportedProfile?.username ?? "unknown",
          reports: [],
        };
      }
      grouped[r.reportedProfileId].reports.push({
        id: r.id,
        contentType: r.contentType,
        contentId: r.contentId,
        reason: r.reason,
        reasonDetails: r.reasonDetails, // ← include details
      });
    }

    res.json({ reports: Object.values(grouped) });
  } catch (error) {
    console.log(error);
    res.status(409).json({ error });
  }
});


router.post("/admin/ban", authMod, async (req, res) => {
  const { reportedProfileId, reportIds = [], blockIds = [] } = req.body;

  try {
    if (reportedProfileId) {
      await prisma.profile.update({
        where: { id: reportedProfileId },
        data: {user:{
        update:{
          isBanned:true
        }
        }},
      });
    }

    if (reportIds.length) {
      await prisma.report.updateMany({
        where: { id: { in: reportIds } },
        data: { status: "actioned" },
      });
    }

    if (blockIds.length) {
      await prisma.block.updateMany({
        where: { id: { in: blockIds } },
        data:{}
        // data: { status: "actioned" },
      });
    }

    res.json({ ok: true });
  } catch (error) {
    console.log(error);
    res.status(409).json({ error: error.message || error });
  }
});

router.post("/admin/dismiss", authMod, async (req, res) => {
  const { reportIds } = req.body;
  try {
    await prisma.report.updateMany({
      where: { id: { in: reportIds } },
      data: { status: "dismissed" },
    });
    res.json({ ok: true });
  } catch (error) {
    console.log(error);
    res.status(409).json({ error });
  }
});

    // router.post("/newsletter",async (req,res)=>{
    //   try{
    //   const{
        
    //       fullName,
    //       igHandle,
    //       email,
    //       frequency,
    //       thirdPlaces
     
      
        
    //   }=req.body
    //   const user = await prisma.user.create({data:{
    //     email:email.toLowerCase(),
    //     subscription: "newsletter",
    //     preferredName:fullName,
    //     igHandle:igHandle,    
    //     emailFrequency:frequency??7
    // }})

    // const token = jwt.sign({ userId:user.id }, process.env.JWT_SECRET);
    // let surveyTemplate = newsletterSurveyTemplate({params:req.body})
    // let confirmationTemplate = subscriptionConfirmation({token,email:email})
    // await resend.emails.send(confirmationTemplate)
    // await resend.emails.send(surveyTemplate)
         
    //         res.status(201).json({user,message:'Success'});
    //       }catch(error){
    //         console.log(error)

    //         res.status(409).json({error})
    //       }
    // })
   

router.post("/api/email-webhook", async (req, res) => {
  const email = req.body;

  console.log("Incoming Email:", email);

  const {
    from,
    to,
    subject,
    text,
    html
  } = email;

  // Save to DB
  // Trigger notification
  // Convert into feedback entry
  // etc.

  res.status(200).send("OK");
});



    const RESEND_WEBHOOK_SECRET = process.env.RESEND_SECRET;

function verifySignature(req) {
  const signature = req.headers["resend-signature"];
  const body = JSON.stringify(req.body);
  const expected = crypto
    .createHmac("sha256", RESEND_WEBHOOK_SECRET)
    .update(body)
    .digest("hex");

  return signature === expected;
}

// ---- Feedback form submission (send email) ----
router.post("/feedback", async (req, res) => {
  try {
    const { preferredName, email, subject, purpose, message } = req.body;

    const template = feedbackTemplate({
      name: preferredName,
      email,
      subject,
      purpose,
      message,
    });

    await resend.emails.send(template);
    console.log("Sent Feedback")
    return res.status(201).json({ message: "Success" });
  } catch (err) {
    console.error("Feedback error:", err);
    return res.status(500).json({ error: err.message });
  }
});

// ---- Webhook for receiving email replies ----
router.post("/email-webhook", express.json(), (req, res) => {
  if (!verifySignature(req)) {
    return res.status(401).json({ error: "Invalid signature" });
  }

  const email = req.body;

  console.log("Received Email:", {
    from: email.from,
    to: email.to,
    subject: email.subject,
    text: email.text,
    html: email.html,
    attachments: email.attachments,
  });


  return res.status(200).json({ received: true });
});




    router.post("/apply/ios",async (req,res)=>{
      let user = null
      const {idToken,fullName,igHandle} = req.body
  const payload = await verifyAppleIdentityToken(idToken)
  
     user =await prisma.user.findFirst({where:{
      email:{equals:payload.email}
     }})
  if(!!user){
    throw new Error("Not Unique")
  }else{
    user = await prisma.user.create({data:{
        email:payload.email.toLowerCase(),
        preferredName:fullName,
        igHandle:igHandle,
    }})
 

      let mailOptions = applyTemplate(user,req.body,false)

     let response  =  await resend.emails.send(mailOptions)
     if(response.error){
      throw response.err
     }else{
     const params = new URLSearchParams({
      applicantId:user.id,
      action:"approve",
      email,
    });
    const parms = `/auth/review?`+params.toString()

     res.status(201).json({path:parms,user,message:'Applied Successfully!'});
  }
}
    })

    router.post("/google",async (req,res)=>{
      const {email,googleId, accessToken}=req.body
      let user = await prisma.user.findFirst({where:{
        email:email
      }})
      if(user.googleId==googleId){
       user = await prisma.user.update({
            where:{
              email:email
            },
            data:{
              googleId:googleId
            }
          })
          let profile= await prisma.profile.findFirst({where:{
            userId:user.id
          }})
          res.json({profile})
      }else{
        res.json({message:"No user found"})
      }
    })
router.post("/register", async (req, res) => {
  try {
    const {
      token,
      referralToken,
      password,
      username,
      profilePicture,
      selfStatement,
      privacy,
      frequency,
      writingSprintSlots,
    } = req.body || {};

    // This is an approval token, not a referral token.
    const approvalToken = token || referralToken;

    if (!approvalToken || !password || !username) {
      return res.status(400).json({
        message: "Token, username, and password are required.",
      });
    }

    // Verify approval token.
    let decoded;

    try {
      decoded = jwt.verify(
        approvalToken,
        process.env.JWT_SECRET
      );
    } catch (error) {
      return res.status(401).json({
        message:
          error.name === "TokenExpiredError"
            ? "Your signup link has expired."
            : "Invalid signup link.",
      });
    }

    const { applicantId, email } = decoded;

    if (
      !applicantId ||
      typeof email !== "string" ||
      !email.trim()
    ) {
      return res.status(401).json({
        message: "Invalid approval token.",
      });
    }

    const existingUser = await prisma.user.findUnique({
      where: {
        id: applicantId,
      },
      include: {
        profiles: true,
      },
    });

    if (!existingUser) {
      return res.status(404).json({
        message: "Applicant not found.",
      });
    }

    if (
      !existingUser.email ||
      existingUser.email.trim().toLowerCase() !==
        email.trim().toLowerCase()
    ) {
      return res.status(401).json({
        message: "This signup link does not match the applicant.",
      });
    }

    if (existingUser.applicationStatus !== "APPROVED") {
      return res.status(403).json({
        message: "Your application has not been approved.",
      });
    }

    // Registration was already completed.
    // Do not send another new-member notification.
    if (existingUser.profiles?.length > 0) {
      const existingProfile = existingUser.profiles[0];

      const authToken = jwt.sign(
        {
          userId: existingUser.id,
          profileId: existingProfile.id,
        },
        process.env.JWT_SECRET
      );

      return res.status(200).json({
        message: "Your account is already registered.",
        firstTime: false,
        profile: existingProfile,
        token: authToken,
      });
    }

    // Sanitize writing sprint slots.
    const validSprintSlots = Object.keys(SPRINT_SLOTS);

    const sanitizedSlots = Array.isArray(writingSprintSlots)
      ? [...new Set(
          writingSprintSlots.filter((slot) =>
            validSprintSlots.includes(slot)
          )
        )]
      : [];

    // Preserve the existing frequency unless a valid value is provided.
    const parsedFrequency =
      frequency === undefined ||
      frequency === null ||
      frequency === ""
        ? existingUser.emailFrequency ?? 1
        : Number(frequency);

    if (!Number.isInteger(parsedFrequency)) {
      return res.status(400).json({
        message: "Invalid email frequency.",
      });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    // Save the password before profile creation.
    await prisma.user.update({
      where: {
        id: existingUser.id,
      },
      data: {
        password: hashedPassword,
        verified: true,
        emailFrequency: parsedFrequency,
      },
    });

    // Create the profile using the existing helper.
    const profile = await createNewProfileForUser({
      username,
      profilePicture,
      selfStatement,
      isPrivate:
        typeof privacy === "boolean" ? privacy : true,
      userId: existingUser.id,
      writingSprintSlots: sanitizedSlots,
    });

    if (!profile?.id) {
      throw new Error(
        "Profile creation did not return a valid profile."
      );
    }

    // Notify existing members only after successful profile creation.
    // Push delivery happens independently of the registration response.
    void notifyExistingProfilesOfNewMember(
      profile,
      existingUser.id
    );

    const authToken = jwt.sign(
      {
        userId: existingUser.id,
        profileId: profile.id,
      },
      process.env.JWT_SECRET
    );

    return res.status(201).json({
      firstTime: true,
      token: authToken,
      profile,
    });
  } catch (error) {
    console.error("Registration error:", error);

    if (error.code === "P2002") {
      return res.status(409).json({
        message: "That username is already taken.",
      });
    }

    return res.status(500).json({
      message: "Unable to complete registration.",
    });
  }
});


    
    router.delete("/session",authMiddleware,async (req,res)=>{

         try{     
      if(req.user){
        await prisma.profile.updateMany({where:{
            userId:{equals:req.user.id}
            
        },data:{
            isActive:false,
        }})
  
      
         
        res.status(200).json({message:"Logged Out"})

 
    }
 
}catch(e){
  console.log(e)
    res.status(404).json({message:"User not found"})
}



    })
router.get("/check-username", async (req, res) => {
  const username = String(req.query.username || "").trim();

  if (!username) {
    return res.status(400).json({
      message: "Username is required",
    });
  }

  try {
    // Normalize before checking.
    const normalized = normalizeUsername(username);

    if (!normalized) {
      return res.json({
        available: false,
        message: "Please choose a valid username",
      });
    }

    // Prevent impersonation or confusing brand variations.
    if (isReservedUsername(username)) {
      return res.json({
        available: false,
        message: "This username is reserved",
      });
    }

    const existingUser = await prisma.profile.findFirst({
      where: {
        username: {
          equals: username,
          mode: "insensitive",
        },
      },
    });

    if (existingUser) {
      return res.json({
        available: false,
        message: "Username is already taken",
      });
    }

    return res.json({
      available: true,
      message: "Username is available",
    });

  } catch (error) {
    console.error("Error checking username:", error);

    return res.status(500).json({
      message: "Internal server error",
    });
  }
});

    return router
}


async function sendEmailSafe(options, label) {
  const res = await resend.emails.send(options)

  if (res.error) {
    console.error(`${label} failed:`, res.error)
    throw new Error(res.error.message)
  }

  return res
}