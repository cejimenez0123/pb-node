
const prisma = require("../db");
const BearerStrategy = require("passport-http-bearer").Strategy;
const jwt = require("jsonwebtoken");

function setUpPassportLocal(passport) {
  passport.use(
    new BearerStrategy(async (token, done) => {
      try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);

        if (!decoded.userId) {
          return done(null, false);
        }

        const user = await prisma.user.findUnique({
          where: {
            id: decoded.userId,
          },
          include: {
            profiles: true,
          },
        });

        if (!user) {
          return done(null, false);
        }

        // Preserve the profile selected when the token was issued.
        if (decoded.profileId) {
          const selectedProfile = user.profiles.find(
            (profile) => profile.id === decoded.profileId
          );

          // Reject tokens referencing a profile that no longer belongs
          // to this user.
          if (!selectedProfile) {
            return done(null, false);
          }

          user.profiles = [
            selectedProfile,
            ...user.profiles.filter(
              (profile) => profile.id !== decoded.profileId
            ),
          ];
        }

        // Includes deletionRequestedAt and deletionScheduledFor
        // automatically, provided those fields exist in the User model.
        return done(null, user);
      } catch (error) {
        return done(error);
      }
    })
  );

  passport.serializeUser((user, done) => {
    done(null, user.id);
  });

  passport.deserializeUser(async (id, done) => {
    try {
      const user = await prisma.user.findUnique({
        where: { id },
        include: {
          profiles: true,
        },
      });

      done(null, user);
    } catch (error) {
      done(error);
    }
  });
}

function checkIfAuthenticated(req, res, next) {
  if (req.isAuthenticated()) {
    return next();
  }

  return res.redirect("/login");
}

module.exports = {
  setUpPassportLocal,
  checkIfAuthenticated,
};
