import { connect, getArg } from "./lib";

const main = async () => {
  const argv = process.argv.slice(2);
  const email = getArg(argv, "email");
  const admin = getArg(argv, "admin");
  if (!email || (admin !== "true" && admin !== "false")) {
    throw new Error("Usage: --env=<file> --email=<email> --admin=true|false [--confirm-project=<id>]");
  }

  const { projectId } = await connect(getArg(argv, "env"));
  const { getAuth } = await import("firebase-admin/auth");
  const { ADMIN_CLAIM } = await import("../src/auth");
  const auth = getAuth();

  const user = await auth.getUserByEmail(email);
  const isAdmin = user.customClaims?.[ADMIN_CLAIM] === true;
  const shouldBeAdmin = admin === "true";
  console.log(`Project: ${projectId} | ${email}: admin ${isAdmin} -> ${shouldBeAdmin}`);

  if (isAdmin === shouldBeAdmin) return;

  if (getArg(argv, "confirm-project") !== projectId) {
    console.log(`Dry run. Pass --confirm-project=${projectId} to write`);
    return;
  }

  await auth.setCustomUserClaims(user.uid, shouldBeAdmin ? { [ADMIN_CLAIM]: true } : null);
  if (!shouldBeAdmin) await auth.revokeRefreshTokens(user.uid);
  console.log(shouldBeAdmin ? "Done. The claim reaches the admin panel within an hour or after signing in again" : "Done. The server rejects the account now; Firestore keeps admin access until its current token expires (up to an hour)");
};

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
