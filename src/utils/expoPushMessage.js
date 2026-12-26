// chooses the avatar to include with a push notification
function notificationAvatar(profilePicture, cloudName) {
  if (typeof profilePicture !== "string" || !cloudName) return null;

  let url;
  try {
    url = new URL(profilePicture);
  } catch {
    return null;
  }
  const uploadPath = `/${cloudName}/image/upload/`;
  if (
    url.origin !== "https://res.cloudinary.com" ||
    url.username ||
    url.password ||
    !url.pathname.startsWith(uploadPath) ||
    !url.pathname.includes("/texting-app/")
  ) {
    return null;
  }

  // keep the circular photo small so android can load it before showing the alert
  const assetPath = url.pathname.slice(uploadPath.length);
  url.pathname = `${uploadPath}c_fill,g_auto,h_96,w_96/r_max/f_png/${assetPath}`;
  return url.href;
}

// builds expo push message
export function buildExpoPushMessage(device, payload, cloudName) {
  const message = {
    to: device.token,
    sound: "default",
    title: payload.title,
    body: payload.body,
    priority: "high",
    channelId: "messages",
    categoryId: payload.categoryId || "CHAT_MESSAGE",
    data: {
      notificationId: payload.notificationId,
      type: payload.type,
      chatId: payload.chatId,
      assignmentId: payload.assignmentId,
      ...(payload.noticeId ? { noticeId: payload.noticeId } : {}),
    },
  };

  if (device.isAndroid && payload.type === "MESSAGE") {
    const image = notificationAvatar(payload.senderProfilePicture, cloudName);
    if (image) message.richContent = { image };
  }

  return message;
}
