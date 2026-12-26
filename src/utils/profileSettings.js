// parses profile update
export function parseProfileUpdate(body, cloudName) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("Invalid profile data.");
  }
  const fields = [
    "fullName",
    "email",
    "username",
    "bio",
    "profilePicture",
    "phoneVisibility",
  ];
  const values = {};
  for (const field of fields) {
    if (!Object.hasOwn(body, field)) continue;
    if (typeof body[field] !== "string") {
      throw new Error(`Invalid ${field}`);
    }
    values[field] = body[field].trim();
  }

  const { fullName, email, username, bio, profilePicture, phoneVisibility } =
    values;
  if (fullName && Buffer.byteLength(fullName) > 100)
    throw new Error("Full name is too long.");
  if (
    email !== undefined &&
    email !== "" &&
    (email.length > 150 ||
      !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(
        email,
      ))
  ) {
    throw new Error("Enter a valid email address.");
  }
  if (username !== undefined && !/^[a-z0-9_]{3,20}$/i.test(username)) {
    throw new Error(
      "Use 3–20 letters, digits, or underscores for your username.",
    );
  }
  if (bio && Buffer.byteLength(bio) > 250) throw new Error("Bio is too long.");
  if (
    profilePicture &&
    (profilePicture.length > 500 ||
      !cloudName ||
      !profilePicture.startsWith(
        `https://res.cloudinary.com/${cloudName}/image/upload/`,
      ) ||
      !profilePicture.includes("/texting-app/"))
  ) {
    throw new Error("Choose a profile picture using the image picker.");
  }
  if (
    phoneVisibility !== undefined &&
    !["PRIVATE", "EVERYONE"].includes(phoneVisibility)
  ) {
    throw new Error("Invalid phone number visibility.");
  }
  return {
    fullName: fullName || null,
    email: email?.toLowerCase() || null,
    updateEmail: email === undefined ? 0 : 1,
    username: username?.toLowerCase() || null,
    bio: bio || null,
    updateBio: bio === undefined ? 0 : 1,
    profilePicture: profilePicture || null,
    phoneVisibility: phoneVisibility || null,
  };
}
