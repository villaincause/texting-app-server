<p align="center">
  <img src="assets/texting-logo.png" width="148" alt="Texting logo">
</p>

<h1 align="center">Texting App Server</h1>

<p align="center">The REST API and Socket.IO server for Texting, a messaging app for classes, study groups, clubs, and small teams.</p>

<p align="center">
  <a href="#local-setup">Setup</a> ·
  <a href="#http-api">HTTP API</a> ·
  <a href="#socketio">Socket.IO</a> ·
  <a href="#deployment-and-operations">Deployment</a> ·
  <a href="https://github.com/nekokaito/texting-app-client">Client repository</a>
</p>

## What the server handles

- Phone-based registration and sign-in, profile and phone privacy settings, contact sync, blocking, and revocable device sessions.
- Direct and group chats with replies, mentions, forwarding, edits, deletion, starred messages, shared resources, and chat wallpapers.
- Group administration with `ADMIN`-only roles (no `OWNER`), sole-admin exit protection (`SOLE_ADMIN_CANNOT_LEAVE`), multi-role members (`CHAT_MEMBER_ROLE`), audience selection for messages, notices, and assignments, and optional group messaging restrictions (`MESSAGING_RESTRICTED`) with per-role restricted-send permission.
- Silent group-event system messages (send `silent=1` or `{"silent": true}` to suppress the system message and notifications), plus study/work group terminology (`STUDY` vs `WORK`, shown as Assignment(s) vs Task(s)).
- Assignment submissions with required submitter fields (ID, section, department, note), submission visibility (`CREATOR_ONLY`, `SELECTED_ROLES`, `ROLE_DEFAULT`), review and rejection, locking, due-date reminders, and an announcements inbox.
- Media uploads and byte-range streaming, live chat and presence events, unread counts, Expo push notifications, and chat or account mute settings.

## Architecture

| Component | Responsibility |
| --- | --- |
| [`src/app.js`](src/app.js) | Node.js HTTP entry point. Parses JSON, dispatches routes, attaches Socket.IO to the same listener, and starts the reminder scheduler after Oracle initializes. |
| [`src/routes/`](src/routes/) and [`src/controllers/`](src/controllers/) | HTTP method and path matching, request validation, access checks, and feature logic. |
| [`src/config/database.js`](src/config/database.js) and [`schema.sql`](schema.sql) | Oracle connection pool and relational schema. Accounts, chat membership, messages, device sessions, coursework, and notifications are stored in Oracle. |
| [`src/socket/`](src/socket/) and [`src/services/`](src/services/) | Socket.IO rooms and presence, device sessions, OTPs, notification delivery, message status, and reminder scheduling. |
| [`src/config/cloudinary.js`](src/config/cloudinary.js) and [`src/utils/mediaPolicy.js`](src/utils/mediaPolicy.js) | Cloudinary configuration and the attachment format and size policy. Busboy parses multipart uploads. |

The server uses JavaScript ES modules and Node's built-in HTTP server. Passwords are hashed with bcrypt. JWTs expire after seven days and are tied to Oracle-backed device sessions. The server uses AES-256-GCM to encrypt stored message text and message attachment URLs, and decrypts those values when serving authorized requests. Legacy plaintext values remain readable.

## Local setup

Use Node.js 24 or newer and npm. You'll also need an Oracle database with a dedicated schema user, a Cloudinary account for media, and BulkSMSBD credentials for SMS verification.

```bash
git clone https://github.com/villaincause/texting-app-server.git
cd texting-app-server
npm ci
```

1. Initialize Oracle using the instructions below.
2. Create an `.env` file in the repository root using the configuration example.
3. Run `npm run dev` and request `/api/health` to confirm the server is listening.

```bash
curl -i http://localhost:5000/api/health
```

Set `EXPO_PUBLIC_API_URL=http://YOUR_SERVER_IP:5000` in the frontend environment. Use your computer's LAN IP when testing from a physical device on the same network. Set this variable to the server's HTTPS origin in a deployed client. The client builds its own API paths from the origin.

### Oracle schema and migrations

**Fresh database.** Run [`schema.sql`](schema.sql) once, connected as the application schema owner. The snapshot includes the changes in the migration list below.

**Existing database.** Check the schema against the migrations and apply only missing changes in the order shown. Apply them before starting the updated server. Migrations are manual Oracle DDL scripts, and the server has no automatic migration runner.

| Migration | Schema change |
| --- | --- |
| [`20261218_profile_settings.sql`](migrations/20261218_profile_settings.sql) | Profile settings and matched contact phone numbers |
| [`20261222_attachment_metadata.sql`](migrations/20261222_attachment_metadata.sql) | Attachment dimensions and duration |
| [`20261222_message_client_id.sql`](migrations/20261222_message_client_id.sql) | Client message IDs and the deduplication index |
| [`20261226_group_profile_picture.sql`](migrations/20261226_group_profile_picture.sql) | Group avatars |
| [`20261226_group_roles.sql`](migrations/20261226_group_roles.sql) | Custom group roles and post audiences |
| [`20261226_linked_devices.sql`](migrations/20261226_linked_devices.sql) | Linked-device records and push-token associations |
| [`20261226_notification_notice_id.sql`](migrations/20261226_notification_notice_id.sql) | Notification-to-notice references |
| [`20261227_device_sessions_and_notification_mute.sql`](migrations/20261227_device_sessions_and_notification_mute.sql) | Session revocation, device details, and account-wide notification mute |
| [`20261228_assignment_attachments_and_file_type_sync.sql`](migrations/20261228_assignment_attachments_and_file_type_sync.sql) | Idempotent `ASSIGNMENT_ATTACHMENT` table and `FILE_TYPE VARCHAR2(150)` widening |
| [`20261229_merge_owner_to_admin_and_multi_role.sql`](migrations/20261229_merge_owner_to_admin_and_multi_role.sql) | `OWNER` merged into `ADMIN` (`CK_CM_ROLE`), `ADMIN_TITLE`, `GROUP_ROLE` permission flags, `CHAT_MEMBER_ROLE` junction table, legacy `CUSTOM_ROLE_ID` dropped |
| [`20261230_group_messaging_restrictions.sql`](migrations/20261230_group_messaging_restrictions.sql) | `GROUP_METADATA.RESTRICT_MESSAGING` and `GROUP_ROLE.ALLOW_RESTRICTED_SEND` flags |
| [`20261231_assignment_config_and_submission_fields.sql`](migrations/20261231_assignment_config_and_submission_fields.sql) | Assignment submission config columns, `ASSIGNMENT_SUBMISSION_VIEWER`, and submission metadata/rejection columns |

### Environment variables

```dotenv
NODE_ENV=development
PORT=5000
DB_USER=texting
DB_PASSWORD=replace_me
DB_CONNECT_STRING=localhost:1521/your_service_name
JWT_SECRET=replace_with_a_random_secret
CHAT_ENCRYPTION_KEY=replace_with_64_hex_characters
BULKSMSBD_API_KEY=replace_me
BULKSMSBD_SENDER_ID=replace_me
CLOUDINARY_CLOUD_NAME=replace_me
CLOUDINARY_API_KEY=replace_me
CLOUDINARY_API_SECRET=replace_me
```

| Variable | Use |
| --- | --- |
| `NODE_ENV` | Defaults to `development`. Set to `production` on a deployment. Registration, sign-in, and phone-change verification use BulkSMSBD in either environment. |
| `PORT` | HTTP and Socket.IO listener port. Defaults to `5000`. |
| `DB_USER`, `DB_PASSWORD`, `DB_CONNECT_STRING` | Oracle credentials and service connect string. Required to initialize the pool. |
| `JWT_SECRET` | JWT signing secret. Set a unique value for each environment. |
| `CHAT_ENCRYPTION_KEY` | 32-byte encryption key encoded as 64 hex characters. Preserve the key alongside protected database backups so stored ciphertext remains readable after a restore. |
| `BULKSMSBD_API_KEY`, `BULKSMSBD_SENDER_ID` | BulkSMSBD credentials for SMS one-time codes. |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | Cloudinary credentials for media operations. |

Run the following command twice and use a separate output for each of `JWT_SECRET` and `CHAT_ENCRYPTION_KEY`.

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

## HTTP API

Use `Authorization: Bearer <token>` for authenticated requests and `Content-Type: application/json` for JSON bodies. Health, account checks, OTP, registration, and login are public. Linked-device operations require a session. Paths use `:name` for a route parameter.

### Authentication, accounts, and contacts

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/health` | Check HTTP availability after pool initialization. The handler does not run a database query. |
| POST | `/api/auth/check-phone` | Check whether a phone number already has an account. |
| POST | `/api/auth/check-username` | Validate username availability. |
| POST | `/api/auth/send-otp` | Send an SMS code for `LOGIN` or `REGISTRATION`. |
| POST | `/api/auth/verify-otp` | Verify and consume an SMS code. |
| POST | `/api/auth/register` | Register using `username`, `phoneNumber`, `password`, and `otp`. Returns a token and user. |
| POST | `/api/auth/login` | Sign in using `identifier`, `password`, and `otp`. Returns a token and user. |
| GET | `/api/auth/linked-devices` | List active sessions and identify the current session. |
| DELETE | `/api/auth/linked-devices`, `/api/auth/linked-devices/:id` | Revoke the current session or a selected device session. |
| GET, PUT | `/api/user/profile` | Read or update the signed-in user's profile. |
| POST | `/api/user/profile/phone/send`, `/api/user/profile/phone/verify` | Send or verify a phone-change code. |
| GET | `/api/users`, `/api/user/:id` | List users or look up a user. |
| POST | `/api/user/:id/block` | Manage a blocked user. |
| GET | `/api/contacts` | List synced contacts. |
| POST | `/api/contacts/sync` | Match `phoneNumbers` against registered users. |
| GET | `/api/search?q=keyword` | Search contacts, direct chats, and groups available to the caller. |

Send an OTP for the account's Bangladesh phone number, then pass the code as a string directly to registration or login. Codes expire after five minutes. Calling `verify-otp` consumes the submitted code, so the next registration or login attempt requires a fresh code.

### Chats and messages

| Method | Path | Purpose |
| --- | --- | --- |
| GET, POST | `/api/chats` | List chats or open a direct chat with `recipientId`. |
| GET | `/api/chats/starred`, `/api/chats/:chatId/starred` | List starred messages across chats or within one chat. |
| GET | `/api/chats/:chatId/shared-resources` | List shared media, links, and documents. |
| PUT, PATCH, POST | `/api/chats/:chatId/wallpaper` | Update a chat wallpaper. |
| POST | `/api/messages` | Persist and broadcast a message. |
| GET | `/api/messages/:chatId` | Read message history or catch up after reconnecting. |
| PATCH, DELETE | `/api/messages/:messageId` | Edit a message or delete it for oneself or everyone, subject to permissions. |
| POST | `/api/messages/:messageId/star` | Toggle a starred message. |

Chat lists accept `limit`, `offset`, `search`, `chatId`, and `category` (`all`, `unread`, or `groups`). Message history supports `limit`, `offset`, `beforeId`, and `afterId`. Use `afterId` with `sync=1` to fetch newer messages in ascending order. Use `clientIds=1` to include client-generated message IDs. Reuse the same `clientMessageId` on send retries so the server can deduplicate the message for the same chat and sender.

```bash
curl -X POST http://localhost:5000/api/messages \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"chatId":42,"messageText":"See you at the study session.","clientMessageId":"demo-42-1"}'
```

### Groups, notices, and assignments

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/api/groups` | Create a group. |
| PATCH | `/api/chats/:chatId/group` | Update group profile fields. |
| GET, POST | `/api/chats/:chatId/members` | List or add members. |
| PATCH, DELETE | `/api/chats/:chatId/members/:userId` | Update membership or remove a member. |
| POST, DELETE | `/api/chats/:chatId/leave` | Leave a group. `DELETE /api/chats/:chatId/members/me` also works. |
| GET, POST | `/api/chats/:chatId/roles` | List or create custom roles. |
| PATCH | `/api/chats/:chatId/roles/:roleId` | Edit a custom role. |
| PATCH | `/api/chats/:chatId/roles/members/:userId` | Set or clear a member's custom role. |
| GET, POST | `/api/chats/:chatId/notices` | List visible notices or publish one. |
| GET, POST | `/api/chats/:chatId/assignments` | List visible assignments or create one. |
| POST | `/api/assignments/:assignmentId/submit` | Submit work for an assignment. |
| GET | `/api/assignments/:assignmentId/submissions` | Review submissions with the required group permissions. |
| PATCH | `/api/assignments/:assignmentId/lock` | Change the assignment's lock state. |

`POST /api/groups/:chatId/members` and `POST /api/groups/:chatId/assignments` also exist and use the group controller. The chat-scoped endpoints integrate with the group timeline and audience selection.

Group management uses `ADMIN` and `MEMBER` roles only; the legacy `OWNER` role was merged into `ADMIN`, and the last remaining admin cannot leave or be demoted (`SOLE_ADMIN_CANNOT_LEAVE`). Members can hold multiple custom roles through `CHAT_MEMBER_ROLE`. Custom roles carry permission flags (`CAN_VIEW_SUBMISSIONS`, `CAN_SEND_MESSAGES`, `CAN_MANAGE_TASKS`, `CAN_MANAGE_ROLES`, `CAN_MANAGE_MEMBERS`, `ALLOW_RESTRICTED_SEND`) and can determine which members receive selected messages, notices, and assignments. When a group enables `RESTRICT_MESSAGING`, members without a role that allows restricted send get HTTP 403 with code `MESSAGING_RESTRICTED`.

Group events (member, role, and settings changes) post a system message unless the caller sends `silent=1` or `{"silent": true}`, which suppresses the system message and its notifications. Studied groups use `STUDY` and display Assignment/Assignments, while `WORK` groups use Task/Tasks.

Assignments support `ALLOW_LATE`, required submitter fields (`REQUIRE_SUBMITTER_ID`, `REQUIRE_SECTION`, `REQUIRE_DEPARTMENT`), and `SUBMISSION_VISIBILITY` (`CREATOR_ONLY`, `SELECTED_ROLES` via `ASSIGNMENT_SUBMISSION_VIEWER`, or `ROLE_DEFAULT`). Submissions store `SUBMITTED_IDENTIFIER`, `SUBMITTED_SECTION`, `SUBMITTED_DEPARTMENT`, a linked `MESSAGE_ID`, and review state (`STATUS` `SUBMITTED`/`REJECTED`, `REJECTION_NOTE`, `REJECTED_BY`, `REJECTED_AT`). Reviewing or rejecting a submission from a blocked user returns HTTP 403 with code `USER_BLOCKED`.

### Media

| Method | Path | Request |
| --- | --- | --- |
| POST | `/api/media/attachments` | Bearer token and one `multipart/form-data` part named `file`. Returns Cloudinary metadata with HTTP 201. |
| POST | `/api/media/profile-picture` | JSON with base64 `image` and `mimeType`. Supports JPEG, PNG, and WebP up to 5 MiB. |
| GET | `/api/media/file`, `/api/media/download`, `/api/media/proxy` | URL-encoded `url` and optional `name`. Streams eligible URLs from the configured Cloudinary account and supports HTTP byte ranges. `?inline=1` serves PDFs for inline preview; `?download=1` and Office files (`.doc/.docx/.xls/.xlsx/.ppt/.pptx`) are served as attachments with CRLF-safe sanitized filenames. |

Attachment limits are **5 MiB** for images, **25 MiB** for video, and **12 MiB** each for audio and documents. The server checks the filename extension and MIME type, stages uploads in the system temporary directory, and allows one active attachment upload per user per process. The upload endpoint returns asset metadata. To send the asset as a message, pass its `secure_url` as an attachment's `url` in `POST /api/messages`.

### Notifications

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/api/notifications/register-token` | Store the device's Expo `pushToken` and associate it with the active session. |
| GET | `/api/notifications` | Read the notification list. |
| GET | `/api/notifications/unread` | Read unread counts. |
| PATCH | `/api/notifications/:id/read` | Mark a notification as read. |
| GET | `/api/notifications/mute/:chatId` | Read per-chat mute status. |
| POST | `/api/notifications/mute` | Set a chat's mute state using `chatId` and `muteOption`. |
| GET, PUT | `/api/notifications/mute-all` | Read or set account-wide mute. Send `minutes` as `15`, `16`, `1440`, or `0` to clear it. |

The notification service persists notification records and can deliver updates over Socket.IO and through the Expo Push API. The reminder scheduler runs every five minutes and checks for assignments due in roughly two days, one day, or one hour. It targets active members in the assignment audience who have yet to submit and records each reminder interval in Oracle.

## Socket.IO

Connect to the HTTP origin using the default `/socket.io/` path and supply the JWT as `auth.token`. The server checks the token and device session, then places the socket in a per-user room. Subscribe to a conversation using `join_chat`. The server checks active membership before accepting the subscription. After reconnecting, rejoin the conversation and use the HTTP history endpoint to recover missed messages.

```js
import { io } from "socket.io-client";

const socket = io("http://localhost:5000", { auth: { token } });

socket.on("connect", () => {
  socket.emit("join_chat", { chatId: 42 }, ({ joined }) => {
    console.log("Subscribed:", joined);
  });
});
```

| Client event | Payload |
| --- | --- |
| `join_chat`, `leave_chat` | `{ chatId }`. `join_chat` supports a `{ joined }` acknowledgment. |
| `typing_start`, `typing_stop` | `{ chatId }` for a subscribed conversation. |
| `message_delivered`, `message_seen` | `{ chatId, messageId }`. |
| `chat_seen` | `{ chatId, throughId }`; marks the conversation read through that message. |
| `get_user_status` | `{ userId }`; requests presence for a user. |

| Server events | Purpose |
| --- | --- |
| `receive_message`, `message_edited`, `message_deleted`, `message_status` | Message and delivery state changes. |
| `chat_list_changed`, `chat_wallpaper_updated` | Conversation list and wallpaper updates. |
| `user_status`, `user_typing` | Presence and typing updates. |
| `group_pinned_update`, `group_profile_updated`, `group_member_left`, `group_member_removed` | Pinned post, profile, and membership updates. |
| `notification:new`, `notification:read` | New notification and read-state updates. |
| `device-session-ended` | Session revoked or expired. |

## Deployment and operations

- Start the service with `npm start` and provide environment variables through the host. Serve the API over HTTPS and forward Socket.IO polling and WebSocket upgrades through the reverse proxy.
- Allow the required upload sizes at the proxy, including multipart overhead, and account for the server's two-minute upload timeout. Ensure the application can write to its system temporary directory.
- Run one server instance with the current configuration. OTPs, socket presence, and upload coordination are process-local, and every process starts a reminder scheduler.
- The Oracle pool starts with two connections and can grow to ten per process. Startup exits if pool creation fails. API errors recognized as Oracle driver or database errors can include `X-Database-Error: 1`. Use an authenticated database-backed request to verify Oracle after deployment.
- Registration and login currently call the BulkSMSBD endpoint over HTTP, and phone changes use its HTTPS endpoint. An HTTPS reverse proxy covers client-to-server traffic.
- Keep JWTs, encryption keys, and provider credentials out of source control. Back up Oracle data and retain the encryption key in your secret store.

## Development commands

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start with nodemon for local development. |
| `npm start` | Start the HTTP server, Socket.IO, and reminder scheduler. |
| `npm test` | Run Node's test runner against `test/*.test.js`. This checkout has no tracked files matching that pattern. |
| `npm run format` | Format the repository with Prettier. |
| `npm run format:check` | Check repository formatting. |

For a smoke check, request health, sign in from the client, verify the session appears under linked devices, and exchange messages between two accounts. Exercise a media upload and check that the recipient can open it. Verify SMS and push delivery with configured providers and a registered device.
