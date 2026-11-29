
const jwt = require("jsonwebtoken");

module.exports = function createApprovalToken(user) {
  return jwt.sign(
    {
      applicantId: user.id,
      email: user.email,
    },
    process.env.JWT_SECRET
  );
};
