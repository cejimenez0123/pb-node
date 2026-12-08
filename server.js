const express = require("express");
let session = require('cookie-session');
const bodyParser = require("body-parser")
const cors = require('cors')
const http = require("http")
const axios = require("axios")
const NodeCache = require("node-cache");
const roleRoutes = require("./routes/role.js")
const authRoutes = require("./routes/auth")
const storyRoutes = require("./routes/story")
const collectionRoutes = require("./routes/collection")
const profileRoutes = require("./routes/profile")
const {
  registerStoryPublicationCron,
} = require("./jobs/storyPublicationCron");

registerStoryPublicationCron();
const {registerSprintCrons} = require("./cron/sprint.js")
const likeRoutes = require("./routes/like.js")
const historyRoutes = require("./routes/history.js")
const commentRoutes = require("./routes/comment.js")
const algoliaRoutes = require("./routes/algolia.js")
const workshopRoutes = require("./routes/workshop.js")
const followRoutes = require("./routes/follow.js")
const eventRoutes = require("./routes/events")
const photoRoutes = require("./routes/photo.js")
const passport = require("passport")
const { weeklyJob,dailyJob } = require("./cron/emails.js");
const hashtagRoutes = require("./routes/hashtag.js")
const {setUpPassportLocal}= require("./middleware/authMiddleware.js")
const { Server } = require('socket.io');
const app = express();
app.use(cors({ origin: "*" }));
app.use(cors())
app.options("*",cors())
const PORT = process.env.PORT
const Sentry = require("@sentry/node");
const logger = (req, _res, next) => {
    const time = new Date().toLocaleTimeString();
    console.log(`${time} ${req.method}: ${req.url}`);
    next();
    };

app.use(logger);

require('dotenv').config();

process.on('unhandledRejection', (reason, promise) => {
  console.error('[FATAL] Unhandled Rejection:', reason);
  Sentry.captureException(reason);
});

process.on('uncaughtException', (err) => {
  console.error('[FATAL] Uncaught Exception:', err);
  Sentry.captureException(err);
  // optionally: process.exit(1) after logging, so your process manager restarts cleanly
});
try{
Sentry.init({
  dsn: process.env.SENTRY_DSN,
  sendDefaultPii: true,
});
}catch(err){
  
}
function authMiddleware(req, res, next) {


  passport.authenticate('bearer', { session: false }, (err, user, info) => {
  

    if (err) return next(err);
    if (!user) return res.status(401).json({ error: 'Unauthorized' });

    req.user = user;
    next();
  })(req, res, next);
}


const prisma = require("./db/index.js");
const findOrCreateLocation = require("./utils/findOrCreateLocation.js");

app.use(bodyParser.urlencoded({ extended: false }))

let domain = process.env.DOMAIN
if(process.env.NODE_ENV=="dev"){
  domain =process.env.DEV_DOMAIN
}
app.use(bodyParser.json({limit: '50mb'}));


setUpPassportLocal(passport);







// ----------------------------------------------
// Session and Passport middleware
// ----------------------------------------------

app.use(
  session({
    secret: process.env.JWT_SECRET,
    resave: false,
    saveUninitialized: true,
    cookie: {
      secure: false,
    },
  })
);

app.use(passport.initialize());
app.use(passport.session());

// ----------------------------------------------
// API routes
// ----------------------------------------------

app.use("/api/photos", photoRoutes(authMiddleware));
app.use("/api/algolia", algoliaRoutes(authMiddleware));
app.use("/history", historyRoutes(authMiddleware));
app.use("/like", likeRoutes(authMiddleware));
app.use("/hashtag", hashtagRoutes(authMiddleware));
app.use("/role", roleRoutes(authMiddleware));
app.use("/auth", authRoutes(authMiddleware));
app.use("/story", storyRoutes({ authMiddleware }));
app.use("/profile", profileRoutes(authMiddleware));
app.use("/collection", collectionRoutes(authMiddleware));
app.use("/comment", commentRoutes(authMiddleware));
app.use("/follow", followRoutes(authMiddleware));
app.use("/workshop", workshopRoutes(authMiddleware));
app.use("/events", eventRoutes(authMiddleware));
app.get('/', (req, res, next) => {

    res.status(200).json({message:"Hello World. The app is working!"})
})



// app.use("/api/photos", photoRoutes(authMiddleware));
// app.use("/api/algolia",algoliaRoutes(authMiddleware))
// app.use("/history",historyRoutes(authMiddleware))
// app.use("/like",likeRoutes(authMiddleware))
// app.use("/hashtag",hashtagRoutes(authMiddleware))
// app.use("/role",roleRoutes(authMiddleware))
// app.use("/auth",authRoutes(authMiddleware))
// app.use("/story",storyRoutes({authMiddleware}))
// app.use("/profile",profileRoutes(authMiddleware))
// app.use("/collection",collectionRoutes(authMiddleware))
// app.use("/comment",commentRoutes(authMiddleware))
// app.use("/follow",followRoutes(authMiddleware))
// app.use("/workshop",workshopRoutes(authMiddleware))
// app.use("/events",eventRoutes(authMiddleware))
// app.use(
//     session({
//     secret: process.env.JWT_SECRET,resave: false,
//     saveUninitialized: true,
//     cookie: { secure: false },
//     }))


//     app.use(passport.session());
//     app.use(passport.initialize());


const activeUsers = new Map();
// socket.id -> registered Profile, including location

const profileSockets = new Map();
// profileId -> Set of socket IDs

const activeStoryEditors = new Map();
// storyId -> { profileId, socketIds: Set }

function getStoryRoom(storyId) {
  return `story:${storyId}`;
}

// --------------------------------------------------
// Profile presence
// --------------------------------------------------

function addProfileSocket(profileId, socketId) {
  if (!profileSockets.has(profileId)) {
    profileSockets.set(profileId, new Set());
  }

  profileSockets.get(profileId).add(socketId);
}

function removeProfileSocket(profileId, socketId) {
  const sockets = profileSockets.get(profileId);

  if (!sockets) return false;

  sockets.delete(socketId);

  if (sockets.size === 0) {
    profileSockets.delete(profileId);
    return true;
  }

  return false;
}

// Useful if you need one entry per person rather than
// one entry per connected device.
function getActiveProfiles() {
  const profiles = new Map();

  for (const profile of activeUsers.values()) {
    if (profile?.id) {
      profiles.set(profile.id, profile);
    }
  }

  return [...profiles.values()];
}

// --------------------------------------------------
// Story editing presence
// --------------------------------------------------

function releaseStoryEditor(storyId, socketId) {
  const editor = activeStoryEditors.get(storyId);

  if (!editor) return;

  editor.socketIds.delete(socketId);

  if (editor.socketIds.size > 0) return;

  activeStoryEditors.delete(storyId);

  io.to(getStoryRoom(storyId)).emit(
    "story:editing:status",
    {
      storyId,
      isEditing: false,
      editorProfileId: null,
    }
  );
}


const server = http.createServer(app);
// --------------------------------------------------
// One Socket.IO connection handler
const io = new Server(server,{    cors: {
    origin: "*",
    methods: ["GET", "POST", "PATCH","PUT", "DELETE", "OPTIONS"],
},});
io.on("connection", (socket) => {

  // ----------------------------------------------
  // Register profile and location
  // ----------------------------------------------

  socket.on("register", async ({ profileId, location } = {}) => {
    try {
      if (!profileId) {
        socket.emit("register:error", {
          message: "Profile ID required.",
        });
        return;
      }

      // Do not allow a socket to switch identities
      // after it has registered.
      if (
        socket.data.profileId &&
        socket.data.profileId !== profileId
      ) {
        socket.emit("register:error", {
          message: "Socket is already registered.",
        });
        return;
      }

      socket.data.profileId = profileId;

      addProfileSocket(profileId, socket.id);

      let localeId;

      if (
        location &&
        Number.isFinite(location.latitude) &&
        Number.isFinite(location.longitude)
      ) {
        const locale = await findOrCreateLocation(
          location.latitude,
          location.longitude,
          location.city || ""
        );

        localeId = locale.id;
      }

      const updatedProfile = await updateProfileWithRetry(
        profileId,
        localeId
      );

      // The socket might disconnect while the database
      // operation is still running.
      if (!socket.connected) {
        activeUsers.delete(socket.id);

        removeProfileSocket(profileId, socket.id);

        if (!profileSockets.has(profileId)) {
          await prisma.profile.updateMany({
            where: { id: profileId },
            data: { isActive: false },
          });
        }

        return;
      }

      activeUsers.set(socket.id, updatedProfile);

      socket.emit("registered", {
        profileId: updatedProfile.id,
      });

    } catch (error) {
      console.error("Socket register error:", error);

      activeUsers.delete(socket.id);

      const lastSocket = removeProfileSocket(
        profileId,
        socket.id
      );

      if (lastSocket) {
        await prisma.profile.updateMany({
          where: { id: profileId },
          data: { isActive: false },
        }).catch(console.error);
      }

      socket.emit("register:error", {
        message: "Unable to register socket.",
      });
    }
  });

  // ----------------------------------------------
  // Join a story room
  // ----------------------------------------------

  socket.on("story:join", async ({ storyId } = {}) => {
    try {
      if (!storyId) return;

      const story = await prisma.story.findUnique({
        where: { id: storyId },
        select: {
          id: true,
          authorId: true,
          isPrivate: true,
        },
      });

      if (!story) {
        socket.emit("story:error", {
          storyId,
          message: "Story not found.",
        });
        return;
      }

      // Safe default: public stories and their authors.
      // Add your existing collection/member access rules
      // here if private stories can be viewed by members.
      if (
        story.isPrivate &&
        story.authorId !== socket.data.profileId
      ) {
        socket.emit("story:error", {
          storyId,
          message: "You do not have access to this story.",
        });
        return;
      }

      socket.join(getStoryRoom(storyId));

      const editor = activeStoryEditors.get(storyId);

      socket.emit("story:presence", {
        storyId,
        isEditing: Boolean(editor),
        editorProfileId: editor?.profileId || null,
      });

    } catch (error) {
      console.error("story:join error:", error);
    }
  });

  // ----------------------------------------------
  // Author starts editing
  // ----------------------------------------------

  socket.on("story:editing:start", async ({ storyId } = {}) => {
    try {
      if (!storyId) return;

      const profileId = socket.data.profileId;

      if (!profileId) {
        socket.emit("story:editing:denied", {
          storyId,
          message: "Please register before editing.",
        });
        return;
      }

      const story = await prisma.story.findUnique({
        where: { id: storyId },
        select: {
          id: true,
          authorId: true,
          status: true,
          finishedAt: true,
        },
      });

      if (!story) {
        socket.emit("story:editing:denied", {
          storyId,
          message: "Story not found.",
        });
        return;
      }

      if (story.authorId !== profileId) {
        socket.emit("story:editing:denied", {
          storyId,
          message: "Only the author can edit this work. Please pause editing.",
        });
        return;
      }

      if (isPublishedAndLocked(story, new Date())) {
        socket.emit("story:editing:denied", {
          storyId,
          message: "This work has been published and can no longer be edited.",
        });
        return;
      }

      let editor = activeStoryEditors.get(storyId);

      // A different profile cannot take the editing session.
      if (editor && editor.profileId !== profileId) {
        socket.emit("story:editing:denied", {
          storyId,
          message: "The author is currently editing this work. Please pause.",
        });
        return;
      }

      if (!editor) {
        editor = {
          profileId,
          socketIds: new Set(),
        };

        activeStoryEditors.set(storyId, editor);
      }

      editor.socketIds.add(socket.id);

      socket.join(getStoryRoom(storyId));

      io.to(getStoryRoom(storyId)).emit(
        "story:editing:status",
        {
          storyId,
          isEditing: true,
          editorProfileId: profileId,
        }
      );

    } catch (error) {
      console.error("story:editing:start error:", error);
    }
  });

  // ----------------------------------------------
  // Author stops editing
  // ----------------------------------------------

  socket.on("story:editing:stop", ({ storyId } = {}) => {
    if (!storyId) return;

    releaseStoryEditor(storyId, socket.id);
  });

  // ----------------------------------------------
  // Leave a story
  // ----------------------------------------------

  socket.on("story:leave", ({ storyId } = {}) => {
    if (!storyId) return;

    releaseStoryEditor(storyId, socket.id);

    socket.leave(getStoryRoom(storyId));
  });

  // ----------------------------------------------
  // Disconnect
  // ----------------------------------------------

  socket.on("disconnect", async () => {
    try {
      const profile = activeUsers.get(socket.id);

      activeUsers.delete(socket.id);

      // Release any editing sessions held by this socket.
      for (const [storyId, editor] of activeStoryEditors) {
        if (editor.socketIds.has(socket.id)) {
          releaseStoryEditor(storyId, socket.id);
        }
      }

      if (!profile) return;

      const lastSocket = removeProfileSocket(
        profile.id,
        socket.id
      );

      if (lastSocket) {
        await prisma.profile.updateMany({
          where: { id: profile.id },
          data: { isActive: false },
        });

        console.log(`User ${profile.id} disconnected`);
      }

    } catch (error) {
      console.error("Socket disconnect error:", error);
    }
  });
});
// --------------------------------------------------

app.set("io", io)



server.listen(PORT, () => {
  registerSprintCrons()
weeklyJob.start()
        console.log(`Server is running`+PORT)
        })

    

         




module.exports = server