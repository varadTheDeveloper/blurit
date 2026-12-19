# How Blurit compares

[Back to Blurit](README.md) · 36 alternatives · Sources checked 18 December 2026

Start with who should see your message, whether you need a login and how long you want it to remain accessible.

| What do you want to do? | Where to look |
|---|---|
| Start a public discussion | [Public boards and forums](#public-boards-and-forums) |
| Join a community run by an independent server | [Federated communities](#federated-communities) |
| Publish through a network of servers or relays | [Federated and relay networks](#federated-and-relay-networks) |
| Send a message to specific people | [Private messaging](#private-messaging) |
| Talk inside a group or organization | [Groups and workspaces](#groups-and-workspaces) |
| Share text through a link | [Links, pastes and secrets](#links-pastes-and-secrets) |

## Blurit in this repository

Both versions show text on a public board without requiring an account. Anyone who can read a post can save a copy. This guide describes the code here. A live site may run a different version or configuration.

| Version | Who runs it? | How long is a post visible? | Can I remove my post early? |
|---|---|---|---|
| Original board | One operator using Cloudflare Workers | 48 hours by default. Moderation or capacity limits can shorten this. | No. You can report a post for review. |
| Experimental relay 0.5.0 | Independent operators choose which servers to follow | Up to 48 hours. Each site can moderate its own feed. | Yes, with the private receipt. The original publisher must be reachable. |

**Original board.** The [Worker](worker/src/index.js) temporarily keeps IP addresses in memory to limit posting and duplicate reports. The [included configuration](worker/wrangler.toml) enables SQLite storage for posts and sets the 48-hour lifetime.

**Experimental relay.** The [entry server](relay/entry.js) sees the connection and the publisher decrypts the request. One operator can run both. [Connected sites](relay/PEERS.md) can show different feeds. If a publisher goes offline, other sites stop showing its posts once their [signed snapshots](relay/snapshots.js) reach two minutes old. This is a freshness check. It does not erase the posts. See [post lifetime](relay/protocol.js), [author receipts](relay/author-client.js) and the [setup guide](relay/START.md).

## How to read the comparison

The README highlights six examples for different reasons. **4chan** and **Reddit** are familiar public discussion boards. **Lemmy** shows how independently run communities share posts. **Nostr** illustrates signed notes on relays. **PrivateBin** and **SimpleX Chat** show what changes when you share a link or start a private conversation. The selections are unranked.

- **Identity** describes what you need to send a message. Posting without an account does not guarantee anonymity.
- **Expiry** describes automatic removal. A timer may be optional. A deletion request may leave copies on other servers, devices or backups.
- **Hosting** describes who runs the service. Self-hosting means you can run your own installation. Federation means separate installations can exchange content.
- **Evidence** comes from project documentation, policies, specifications and source code. “Unverified” means the cited sources did not establish the behavior. Settings vary by host, plan and version. This is a documentation review, with no independent privacy testing or security audit.

## Public boards and forums

Stack Overflow allows guest answers on some questions. Hacker News requires a login to submit stories, and Lobsters requires an invitation to join.

| Platform | Audience | What a sender needs | Expiry and removal | Hosting |
|---|---|---|---|---|
| **4chan** | Public imageboard threads | No account required. Names optional | Threads disappear as boards fill. Authors can delete posts with their password cookie where allowed. | 4chan hosts the boards |
| **Hacker News** | Public stories and threaded comments | Must sign in to submit | Authors can delete posts or request removal. Account histories generally remain. | Y Combinator hosts the site |
| **Reddit** | Varies by community | Account and community permission required | Authors can delete posts and comments. Deleting your account leaves them visible. | Reddit hosts communities |
| **Lobsters** | Public computing stories and discussions | Invite-only account required | Authors can delete comments within 14 days. After that, they can remove their name instead. | Lobsters runs its own site |
| **Stack Overflow** | Public programming questions and answers | Register to ask. Guests can answer open, unprotected questions | Authors can delete eligible questions. Some questions are deleted automatically under specific rules. | Stack Exchange network |
| **Discourse** | Public or private forum categories | Account usually required | Authors can delete eligible replies within site limits. Optional timers automatically delete replies. | Self-hosted or managed by Discourse |

**Details and sources**

- **4chan** — 4chan restricts access to adults aged 18 and over. Starting a thread generally requires an image. Some boards and threads restrict author deletion. [Posting, deletion and thread pruning](https://4chan.org/faq) · [Global rules and age restriction](https://4chan.org/rules)
- **Hacker News** — Story and comment rankings consider both votes and age, alongside moderation and other factors. [Ranking and deletion FAQ](https://news.ycombinator.com/newsfaq.html) · [Submission login requirement](https://news.ycombinator.com/submit) · [Official public data API](https://github.com/HackerNews/API)
- **Reddit** — Restricted communities can let everyone read discussions while limiting posting or commenting to approved members. [Community types and posting permissions](https://support.reddithelp.com/hc/en-us/articles/360060416112-What-are-public-restricted-private-and-premium-only-communities) · [Account deletion and existing contributions](https://support.reddithelp.com/hc/en-us/articles/360043047932-If-I-delete-my-account-what-happens-to-my-username-posts-and-comments) · [Privacy and content storage](https://www.reddit.com/policies/privacy-policy)
- **Lobsters** — The public invitation tree shows who invited each registered user, making account relationships visible. [Community scope and invitation tree](https://lobste.rs/about) · [Account access and invitations](https://lobste.rs/login) · [Comment deletion and disowning rules](https://raw.githubusercontent.com/lobsters/lobsters/main/app/models/comment.rb) · [Official repository and hosting model](https://github.com/lobsters/lobsters)
- **Stack Overflow** — Authors cannot delete questions with multiple answers, an upvoted or accepted answer, or an existing answer that received a bounty. [Public Q&A format](https://stackoverflow.com/tour) · [Registration and guest participation](https://stackoverflow.com/help/why-register) · [Question deletion restrictions](https://stackoverflow.com/help/deleted-questions) · [Public network terms](https://stackoverflow.com/legal/terms-of-service/public) · [Protected question restrictions](https://stackoverflow.com/help/privileges/protect-questions)
- **Discourse** — Anonymous mode lets logged-in members switch to a separate anonymous account when the forum enables it. [Posting accounts and anonymous mode](https://meta.discourse.org/t/posting-without-signup/299644) · [Self-hosting and managed hosting](https://github.com/discourse/discourse/blob/main/docs/INSTALL-cloud.md) · [Post permissions and deletion limits](https://raw.githubusercontent.com/discourse/discourse/main/lib/guardian/post_guardian.rb) · [Topic timers and automatic reply deletion](https://raw.githubusercontent.com/discourse/discourse/main/app/models/topic_timer.rb)

[Back to top](#how-blurit-compares)

## Federated communities

PieFed lets administrators keep entire communities local, while Misskey lets authors limit individual notes to their own server.

| Platform | Audience | What a sender needs | Expiry and removal | Hosting |
|---|---|---|---|---|
| **Lemmy** | Public community discussions | Lemmy server account required | Authors can delete posts and undo deletion. Default expiry unverified. | Independent servers using ActivityPub |
| **PieFed** | Local or federated community discussions | Account required | Authors can delete posts. Admins can set automatic expiry for each community. | Independent servers with local-only options |
| **Mbin** | Magazine discussions and short posts | Registered account with username required | Authorized users can delete entries. Admins can permanently erase local entries and microblog posts. Default expiry unverified. | Independent servers using ActivityPub |
| **Mastodon** | Public, followers or selected recipients | Server account required | Authors can delete posts. Automatic deletion by age is off by default. | Independent servers exchange posts |
| **Misskey** | Public, followers or selected recipients | Misskey server account required | Authors can delete their notes. Default expiry unverified. | Independent servers using ActivityPub |
| **Pixelfed** | Photo profiles and social feeds | Must sign into a Pixelfed account | Authors can delete posts. Default expiry unverified for ordinary posts. | Independent servers using ActivityPub |

**Details and sources**

- **Lemmy** — Every post requires a title, but the body is optional and comments support nested replies. [Accounts, communities and posting](https://join-lemmy.org/docs/users/01-getting-started.html) · [Federation and deletion activities](https://join-lemmy.org/docs/contributors/05-federation.html)
- **PieFed** — The Active sorting option brings threads with recent comments back to the top. [User guide and browsing](https://join.piefed.social/docs/user-guide/) · [Community and federation settings](https://join.piefed.social/features/) · [Community retention settings](https://join.piefed.social/2026/10/11/reducing-piefed-storage-usage/) · [Author deletion and post controls](https://join.piefed.social/2026/08/04/anti-fascist-piefed-features/)
- **Mbin** — Users can follow entire domains alongside individual accounts and topic-based magazines to customize their homepage. [Registration and magazine guide](https://docs.joinmbin.org/user/user_guide/) · [Federation and ActivityPub](https://docs.joinmbin.org/user/FAQ/) · [Entry creation and deletion permissions](https://docs.joinmbin.org/api/)
- **Mastodon** — Quiet public posts remain accessible through their links while staying out of public timelines. [Server selection and registration](https://docs.joinmastodon.org/user/signup/) · [Posting and audience visibility](https://docs.joinmastodon.org/user/posting/) · [Author deletion](https://docs.joinmastodon.org/methods/statuses/) · [Automatic deletion defaults and settings](https://raw.githubusercontent.com/mastodon/mastodon/main/app/controllers/statuses_cleanup_controller.rb)
- **Misskey** — The Local Only option prevents a note from being federated to other servers. [Server registration](https://misskey-hub.net/en/docs/for-users/onboarding/join-server/) · [Notes and visibility options](https://misskey-hub.net/en/docs/for-users/features/note/) · [Note deletion permissions](https://raw.githubusercontent.com/misskey-dev/misskey/develop/packages/backend/src/server/api/endpoints/notes/delete.ts) · [Federated server software](https://github.com/misskey-dev/misskey)
- **Pixelfed** — Authors can disable comments when publishing a post and pin public posts to their profiles. [Publishing, deletion and post controls](https://developers.pixelfed.org/api/statuses) · [Photo sharing, federation and server hosting](https://github.com/pixelfed/pixelfed)

[Back to top](#how-blurit-compares)

## Federated and relay networks

Hubzilla lets authors set an expiry date for each post. Nostr lets authors request expiry, but individual relays decide whether to honor it.

| Platform | Audience | What a sender needs | Expiry and removal | Hosting |
|---|---|---|---|---|
| **Nostr** | Public notes in compatible apps | A key pair to sign posts | Authors can request deletion or set an expiry. Relay servers may keep copies. | Independent relay servers store notes |
| **Bluesky** | Public feeds and profiles | Account required to publish | Authors can delete posts immediately from the app. Server deletion can take longer. | Bluesky or independent data hosting |
| **diaspora\*** | Public or selected groups | Account on a server called a pod | Authors can delete posts. Other pods can receive removal requests. | Independent pods exchange posts |
| **Friendica** | Public, selected contacts or groups | Account on a Friendica server | Authors can delete posts, notifying recipients. Server admins can set expiry. | Independent servers exchange posts |
| **Hubzilla** | Public or restricted channel audiences | Registered hub account and publishing channel required | Authors can set an optional expiry date for each post. | Independent hubs exchange channel posts |
| **GoToSocial** | Public, unlisted, followers-only or direct | GoToSocial server account required | Authors can delete posts. Other servers receive requests to remove stored copies. | Independent servers using ActivityPub |

**Details and sources**

- **Nostr** — You can switch clients while keeping the same identity and followers by using your existing keys. [NIP-01 protocol and signatures](https://github.com/nostr-protocol/nips/blob/master/01.md) · [NIP-09 deletion requests](https://github.com/nostr-protocol/nips/blob/master/09.md) · [NIP-40 optional expiration](https://github.com/nostr-protocol/nips/blob/master/40.md) · [Clients, relays and identity](https://nostr.com/info)
- **Bluesky** — Users can choose custom feeds that select posts using different algorithms. [Public visibility, feeds and deletion](https://bsky.social/about/blog/5-19-2023-user-faq) · [Federation and independent hosting](https://bsky.social/about/blog/02-22-2024-open-social-web) · [Account requirements](https://bsky.social/about/support/tos)
- **diaspora\*** — Contact groups called aspects let you choose which groups receive a limited post. [Post visibility, aspects and deletion](https://diaspora.github.io/api-documentation/routes/posts.html) · [Authenticated access and permissions](https://diaspora.github.io/api-documentation/scopes.html) · [Federated delivery between pods](https://diaspora.github.io/diaspora_federation/federation/routes.html) · [Federated retractions](https://diaspora.github.io/diaspora_federation/entities/retraction.html)
- **Friendica** — You cannot change a post's audience after publishing, so check its permissions before sharing. [Account registration and network](https://wiki.friendi.ca/docs/account-basics) · [Audience controls and deletion](https://wiki.friendi.ca/docs/groups-and-privacy) · [Server expiry configuration](https://github.com/friendica/friendica/wiki/Running-a-public-or-community-server)
- **Hubzilla** — You can clone a channel onto another hub, keeping subsequent posts and messages accessible if the original hub goes offline. [Accounts, channels and visibility](https://hubzilla.org/help/member/accounts_profiles_channels_basics) · [Post editor and expiry dates](https://hubzilla.org/help/member/posting) · [Hub architecture and channel cloning](https://hubzilla.org/help/about)
- **GoToSocial** — New accounts default to unlisted posts, which followers can boost but which do not appear in public timelines. [Post visibility and defaults](https://docs.gotosocial.org/en/stable/user_guide/posts/) · [Account settings and federated visibility](https://docs.gotosocial.org/en/stable/user_guide/settings/) · [Federated post deletion](https://docs.gotosocial.org/en/v0.22.2/federation/posts/)

[Back to top](#how-blurit-compares)

## Private messaging

Signal requires a phone number to register, Threema makes phone linking optional, and SimpleX Chat uses local profiles without network-wide identifiers.

| Platform | Audience | What a sender needs | Expiry and removal | Hosting |
|---|---|---|---|---|
| **SimpleX Chat** | Private chats via links or QR | Local profile without a network-wide user ID | Optional timers. Senders can request deletion for everyone within 24 hours. | Chosen or self-hosted relay servers |
| **Signal** | Private individual or group chats | Phone number required. Username optional | Optional disappearing messages. Senders can try deleting for everyone within 24 hours. | Signal servers queue encrypted messages |
| **Session** | Private individual or group chats | Persistent Session Account ID required | Optional timers. Clearing a private chat removes history only from your device. | Session Nodes temporarily store messages |
| **Briar** | Private chats, invited groups, shared forums | Local account with nickname and password required | Optional timers automatically delete messages in private chats. | Devices connect over Tor, Bluetooth or Wi-Fi |
| **Threema** | Private individual or group chats | Generated ID and key pair. Phone optional | Optional automatic local deletion. Delete for everyone within six hours on supported versions. | Threema servers deliver. Devices store history |
| **Element** | Public or restricted Matrix rooms | Matrix server account usually required | Authors can remove message content. Automatic expiry depends on server support and settings. | Independent Matrix servers exchange messages |

**Details and sources**

- **SimpleX Chat** — By default, deleting a message for everyone marks it as deleted. Full removal requires the corresponding conversation setting. [Profiles, connection links and relay operators](https://simplex.chat/privacy/) · [Disappearing messages and deletion controls](https://simplex.chat/docs/guide/send-messages.html)
- **Signal** — A username lets someone initiate contact without knowing your phone number, although registration still requires one. [Account registration and message delivery](https://signal.org/legal/) · [Phone number privacy and usernames](https://support.signal.org/hc/en-us/articles/6712070553754-Phone-Number-Privacy-and-Usernames) · [Disappearing message settings](https://support.signal.org/hc/en-us/articles/360007320771-Set-and-manage-disappearing-messages) · [Deletion for everyone and its limitations](https://support.signal.org/hc/en-us/articles/360050426432-Delete-for-everyone)
- **Session** — Session documents a 14-day storage window on its network. Copies can remain on the sender’s and recipient’s devices. [Connecting through Account IDs](https://sessionapp.zendesk.com/hc/en-us/articles/4439163947929-How-do-I-share-my-Session-Account-ID) · [Message storage and network retention](https://sessionapp.zendesk.com/hc/en-us/articles/4439131088665-Where-are-my-messages-being-stored) · [Disappearing message modes](https://sessionapp.zendesk.com/hc/en-us/articles/29822228029593-How-do-I-enable-disappearing-messages-on-my-device) · [Local chat history deletion](https://sessionapp.zendesk.com/hc/en-us/articles/48412282126105-How-do-I-clear-the-chat-history-of-a-conversation)
- **Briar** — Nearby contacts can exchange messages over Bluetooth or Wi-Fi during an internet outage. [Accounts, contacts, forums and synchronization](https://briarproject.org/manual/) · [Disappearing messages in private conversations](https://www.briarproject.org/news/2021-briar-1.3-released/)
- **Threema** — Threema removes a message from its server after successful delivery, while the recipient’s device can retain it. [Threema IDs and key pairs](https://threema.com/en/faq/threema-id) · [Server storage and delivery](https://threema.com/en/faq/data) · [Sent message deletion limits](https://threema.com/en/faq/editdelete) · [Automatic local storage cleanup](https://threema.com/en/faq/storage-management)
- **Element** — Element is a client for the Matrix protocol, so people using different compatible clients and homeservers can participate in the same room. [Element client and Matrix accounts](https://docs.element.io/latest/element-support/frequently-asked-questions/) · [Matrix clients, accounts and federation](https://matrix.org/docs/matrix-concepts/elements-of-matrix/) · [Matrix room access and event redaction](https://spec.matrix.org/latest/client-server-api/) · [Synapse server retention policies](https://element-hq.github.io/synapse/latest/message_retention_policies)

[Back to top](#how-blurit-compares)

## Groups and workspaces

Check deletion permissions before posting, since Slack owners can restrict removal and Mattermost preserves deleted messages in its database by default.

| Platform | Audience | What a sender needs | Expiry and removal | Hosting |
|---|---|---|---|---|
| **Discord** | Server members with channel access | Discord account, server membership and posting permission | No standard expiry. Authors can delete messages while they have channel access. | Discord hosts and stores messages |
| **Telegram** | Direct chats, groups and broadcast channels | Phone-linked account and applicable posting permissions | Optional timers. Either person can delete a direct chat for both. Group members can delete their own messages. | Telegram cloud or device-specific Secret Chats |
| **Slack** | Workspace channels and direct chats | Workspace account and appropriate channel access | Paid default is workspace lifetime. Free plans keep messages 90 days or one year. Authors usually control deletion. | Slack hosts workspaces |
| **Zulip** | Organization channels, sometimes publicly readable | Organization account required to post | No default expiry. Organization or channel rules can set expiry and restrict author deletion. | Zulip Cloud or self-hosted servers |
| **Mattermost** | Public or private channels, direct chats | Workspace account using the organization's login method | No default expiry. Authors can delete unless restricted. Enterprise admins can set expiry. | Organizations can host their own servers |
| **Rocket.Chat** | Workspace-wide or invite-only channels | Workspace membership and channel posting permission required | No default expiry. Admins can enable automatic deletion and limit when authors can delete messages. | Cloud, self-hosted or isolated servers |

**Details and sources**

- **Discord** — Deleting your account leaves previously shared messages visible without linking them to your account. [Accounts and server channels](https://support.discord.com/hc/en-us/articles/360045138571-Beginner-s-Guide-to-Discord) · [Channel permissions](https://support.discord.com/hc/en-us/articles/10543994968087-Channel-Permissions-Settings-101) · [Message retention and deletion](https://support.discord.com/hc/en-us/articles/5431812448791-How-long-Discord-keeps-your-information)
- **Telegram** — Public groups and channels use cloud chats. Telegram reserves end-to-end encryption for Secret Chats. [Accounts, groups and message deletion](https://telegram.org/faq) · [Cloud storage and encryption](https://telegram.org/privacy) · [Optional global auto-delete timer](https://telegram.org/blog/ultimate-privacy-topics-2-0)
- **Slack** — Workspace owners can restrict members' ability to delete their own messages. [Workspace accounts and membership](https://slack.com/help/articles/212675257-Join-a-Slack-workspace) · [Channel visibility and access](https://slack.com/help/articles/360017938993-What-is-a-channel) · [Retention by subscription plan](https://slack.com/help/articles/203457187-Customize-data-retention-in-Slack) · [Author deletion permissions](https://slack.com/help/articles/202395258-Edit-or-delete-messages)
- **Zulip** — Visitors can search web-public channel history without signing in, but cannot send messages or participate in polls. [Public reading and posting restrictions](https://zulip.com/help/public-access-option) · [Message retention policies](https://zulip.com/help/message-retention-policy) · [Deletion permissions and time limits](https://zulip.com/help/restrict-message-editing-and-deletion) · [Cloud and self-hosting options](https://zulip.com/help/zulip-cloud-or-self-hosting)
- **Mattermost** — By default, deleting a message removes it from the interface while preserving it in the database. [Workspace authentication](https://docs.mattermost.com/end-user-guide/access/access-your-workspace) · [Sending and deleting messages](https://docs.mattermost.com/end-user-guide/collaborate/send-messages) · [Retention and database deletion](https://docs.mattermost.com/administration-guide/comply/data-retention-policy) · [Independent isolated deployments](https://docs.mattermost.com/deployment-guide/deployment-scenarios/air-gapped-deployment)
- **Rocket.Chat** — Retention policies can exempt pinned messages, allowing selected posts to survive automatic deletion. [Channel access and posting permissions](https://docs.rocket.chat/docs/channels) · [Message deletion settings](https://docs.rocket.chat/docs/message) · [Retention rules and pinned exceptions](https://docs.rocket.chat/docs/configure-retention-policies) · [Deployment models](https://docs.rocket.chat/docs)

[Back to top](#how-blurit-compares)

## Links, pastes and secrets

For short-lived links, dpaste.com defaults to one day, Yopass defaults to one hour and one download, and OneTimeSecret deletes secrets upon reveal.

| Platform | Audience | What a sender needs | Expiry and removal | Hosting |
|---|---|---|---|---|
| **PrivateBin** | Link recipients, sometimes with a password | Open servers require no account | Sample settings use one week. Hosts can change timers. Authors get a deletion token. | Independent servers store encrypted pastes |
| **Pastebin.com** | Public, unlisted or private pastes | Guests can post public or unlisted pastes. Private pastes require membership | Optional expiry. Members can delete their pastes. Guests must request removal. | Pastebin.com hosts the service |
| **dpaste.com** | Unlisted links or optional public listings | Guests can paste. Public listings require an account | One day by default, adjustable from 1 to 365 days. Account holders can delete their pastes. | dpaste.com hosts the service |
| **Yopass** | Link recipients | No account required for standard sharing | One hour and one download by default. Server operators can change or enforce these limits. | Self-hosted with a public demo |
| **OneTimeSecret** | Individual recipients of single-use links | No login for links. Email delivery requires login | Deleted when revealed or at chosen expiry. Senders can use their receipt to destroy unread secrets early. | Hosted service or self-hosted software |
| **Telegraph** | Public articles shared by link | No browser login required. Bot login optional | Authors can edit pages. Automatic expiry and author deletion are unverified. | Telegram hosts Telegraph |

**Details and sources**

- **PrivateBin** — The link contains the decryption key, so anyone with the full link can read a paste unless password protection is enabled. [Privacy model and features](https://github.com/PrivateBin/PrivateBin) · [Paste creation and deletion protocol](https://github.com/PrivateBin/PrivateBin/wiki/API) · [Default expiration settings](https://raw.githubusercontent.com/PrivateBin/PrivateBin/master/cfg/conf.sample.php) · [Public instance editor](https://privatebin.net/)
- **Pastebin.com** — Public pastes appear in the archive and can be indexed by search engines. Unlisted pastes remain accessible through their links. [Visibility, guest access and retention FAQ](https://pastebin.com/faq) · [Paste creation and expiration options](https://pastebin.com/doc_api)
- **dpaste.com** — Clicking a line number creates a link directly to that line, useful for discussing specific parts of shared code. [Expiry, visibility and account features](https://dpaste.com/help/) · [Creation and ownership rules](https://dpaste.com/api/) · [Service and hosting information](https://dpaste.com/about/)
- **Yopass** — The browser encrypts the secret before upload and includes the decryption key in the shared link. [Sharing workflow and self-hosting](https://github.com/jhaals/yopass/blob/master/README.md) · [Default timers and download restrictions](https://yopass.se/docs/server-options)
- **OneTimeSecret** — A receipt lasts twice the selected secret lifetime, allowing the sender to check its status after the content disappears. [Sharing, expiry and early deletion](https://docs.onetimesecret.com/en/share) · [Reveal and receipt status definitions](https://docs.onetimesecret.com/en/start/glossary) · [Source repository and self-hosting](https://github.com/onetimesecret/onetimesecret)
- **Telegraph** — The optional Telegraph bot lets authors manage articles across devices and retrieve page view statistics. [Publishing without login and bot management](https://telegram.org/blog/telegraph) · [Page creation and editing API](https://telegra.ph/api) · [Telegram's Telegraph launch announcement](https://telegram.org/blog/instant-view)

[Back to top](#how-blurit-compares)

## Suggest a correction

Include the platform, the setting or version you checked and a link to the relevant documentation or code. If a feature is optional, say whether it starts enabled.
