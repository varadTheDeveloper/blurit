# Blurit 0.5.0

The board uses the original Blurit interface with a new encrypted transport. For a fresh Ubuntu VPS use the [guided installer](../INSTALL.md). Its **Join Blurit** option establishes a direct, two-way link with the live publisher when both sides verify the connection and have room. The managed follow lists below are a separate option.

## Start your own independent site

Use Node.js 26 in the extracted source folder. These commands create your first local site. No other server needs to exist.

```sh
npm ci
node blurit.js init my-site blurit http://127.0.0.1:8787 http://127.0.0.1:8790 --share
node blurit.js run my-site
```

Open [your board](http://127.0.0.1:8790/). Keep this terminal open. To stop, press Ctrl+C. To restart, repeat only the last command. In a second terminal, run `node blurit.js dashboard my-site` and open its private address. Reload it after changes. Only the operator needs this dashboard.

The example opts into sharing your public invitation with other sites on this computer. Omit `--share` for manual distribution only. Keep the rest of the site folder private. See [how to connect two servers](PEERS.md) for steps, profile export and the VPS plan.

To see what happens when the founder goes offline, run `npm run check-founder` in a second terminal. It creates three temporary sites, checks discovery, shuts down the first and verifies publication and deletion at the other two. Allow about 90 seconds.

## Try the temporary demo

1. Install Node.js 26. Open a terminal inside the extracted source folder containing `package.json`.
2. Run `npm ci` and then `npm run open-demo`. Leave the terminal open.
3. Open [the independent frontend](http://127.0.0.1:18889/). Wait for the countdown, post synthetic text and save the private deletion receipt. Allow about 20 seconds for replication. Visit [another operator](http://127.0.0.1:19791/#single) to check the copy.

Use **connection** for routing and **deletion receipts** to remove your post. The board uses manual refresh and pagination so background polling does not consume your next 15-second action window. Ctrl + Enter or Command + Enter posts when ready. The footer explains privacy and reporting in place.

Type `down A` in the demo terminal and refresh inside the independent website. With switching enabled, the browser can still read from B. Type `up A` to restart A. Type `exit` to stop the demo and remove its temporary keys, posts and profile. Never put real content or personal data into this test. Run `npm run web-demo` separately to try signed membership.

## Pick how to host the frontend

| Option | What to run | What it connects to |
| --- | --- | --- |
| Built into an entry | `node blurit.js run my-site` for managed open mode | The paired publisher via the entry |
| Independent host or GitHub Pages | Publish the supplied Pages ZIP contents or build a configured site below | Entry URLs checked against signed network information |
| Downloadable client | In the portable folder, run `node static-server.mjs .` then open [the client](http://127.0.0.1:18888/) | A trusted public profile you select locally |

The Pages ZIP contains just `index.html`, `app.js` and `style.css`. Publish the extracted files at the root of the Pages artifact or another HTTPS host. They work under a project subpath. The portable ZIP also contains the local server. Both start with a network chooser because there is no production network configured yet. No remote entry is contacted before Connect. Never select a private key or environment file.

**Try the downloadable client with the demo.** Keep the demo running, use the profile path printed in its terminal and select that JSON file in the portable client. Check the entries and click Connect. The demo profile only works on the machine running that session. Never publish it. After operators set up a real network, they distribute its public profile through a trusted channel.

**Build a configured frontend for the older manual or signed setup.** Set `TRUST_FILE` and `DIRECTORY_FILE` to your verified public JSON files. For frontend builds set `SEEDS_FILE` to a separate JSON array of entry URLs included in the directory, such as `["https://entry-a.example","https://entry-b.example"]`. The first is preferred unless `ENTRY_URL` specifies another listed entry. Then run the following commands from the source folder.

```sh
node static-build.js dist
node portable-build.js --profile public-profile.json
```

Publish just the three files in `dist`. Share the public profile separately with portable users. Use a new output filename for each profile. The profile contains public network information only. Avoid embedding secret values in any frontend. To reproduce the chooser bundle, run `node portable-build.js new-portable-folder`.

On each participating entry, set `FRONTEND_ORIGINS` to approved origins separated by commas. For example, `https://your-account.github.io,https://board.example,http://127.0.0.1:18888`. A GitHub project path is excluded. All sites on a shared origin have the same browser privileges. Prefer a dedicated origin. Public sites use one entry by default. Opting into switching allows checks across the configured seeds and one alternate read route. The temporary demo enables this automatically on loopback. Managed sites start with switching off. Append `#single` before visiting the demo to disable it.

## Choose a network model

**Open mode** lets anyone run a publisher without a majority vote. Each operator explicitly chooses which self-signed public cards to follow. A new site can begin with its own card. Following is one-way. Other sites see your posts once they choose to follow you. Up to 16 publishers can be included in a local list. Managed sites [discover candidates automatically](PEERS.md). You decide whom to follow. The [older manual setup](OPEN.md) also works.

**Signed mode** shares a common directory with 2–16 publishers and 3–9 voter keys. An absolute majority signs membership changes. Supervisors refresh from configured publishers. Static browsers check approved entries on initial load and manual reads, verify signatures and retain the public version history when browser storage allows. A directory expires in at most seven days. Renew early. If all configured seeds are retired, distribute a new verified profile. [Signed setup](MESH.md) and [optional DNS discovery](DNS.md) cover this mode. DNS can suggest only previously authorized publisher URLs.

Both modes retain the 48-hour post lifetime. If an original publisher goes offline, a mirror's proof expires in at most two minutes. Readers then lose access to those posts until the publisher returns. Other sites can continue posting. A mirror can withhold content and a dishonest publisher can sign conflicting views. Each site has a 1,000-record limit including active removal records.

## Deletion and privacy

Each new network post created in the browser gets its own secret. The publisher stores a hash in a private table. The browser keeps the receipt in memory until the page closes or you clear it. Save it privately if you want to delete later. Anyone with the receipt can request deletion. If publication succeeds but the response is lost, you may have no usable receipt. Receipts are unavailable for earlier posts and the legacy single-pair demo.

Deletion requires confirmation and goes to the original publisher through its paired entry. A valid request replaces the public text with a signed removal. Other cooperating sites apply the change on synchronization. A previously displayed copy may remain until its signed proof expires and the browser checks again. A local moderator can hide an imported post on that site. Reports go to the receiving publisher for review. Screenshots, archives, backups and independent copies can survive.

An entry sees the connection. A publisher decrypts the request. A frontend host can change the code it serves. Collusion, traffic timing, identifying text and logging can expose authors. Use independent operators and verify client releases. Never promise perfect anonymity or universal erasure.

## Operator handoff and verification

- [Linux installation and proxy templates](deploy/DEPLOY.md) cover the entry and publisher, credentials, TLS, DNS and preflight checks.
- [Tor setup](TOR.md) and [temporary live transport check](TOR-CHECK.md) describe separate onion service testing.
- [0.5.0 test results](RESULTS-0.5.md) cover synthetic traffic, browser behavior and independent-service limitations.
- [Security review handoff](REVIEW.md) lists what an external reviewer should investigate.

The source patch adds a separate `relay/` directory to the original repository. The original production frontend and Cloudflare routes remain unchanged. Earlier cryptographic domain separators remain unchanged so older signatures and test vectors verify correctly.
