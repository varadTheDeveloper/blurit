# Blurit v5: a board nobody owns

An experimental redesign of Blurit. It runs separately from the live board and does not share its feed.

**Not independently audited.** Read [what it protects and what it does not](THREATS.md) first.

## What changed

| | Live relay (0.5) | v5 |
|---|---|---|
| Who owns a post | The server that published it | Nobody. Each post has its own one-time key |
| If that server goes offline | Its posts disappear from other boards after about 2 minutes | Every node still has them |
| Deleting your post | Only through the original server | Through any node |
| Can one operator connect your IP address to your text? | Yes. Each entry server sends only to its own publisher | Not when the route has several operators. Yes when one operator runs every stop |
| Hiding when you post | Requests are sent when you act | Constant random traffic. A post replaces an empty packet |
| Running a server | A domain, a public IP address and open ports | Any computer with Tor |
| Network size | 16 linked publishers | Up to 1,000 known nodes, tested with 60 on one computer |
| Recorded traffic | At risk from future quantum computers | Post-quantum hybrid encryption |
| Replies | No | Yes, in one-level conversations |
| Nodes that drop posts | Not detected | Found with test packets and avoided |
| Time to appear | Seconds | Usually 1 to 2 minutes. The delay is part of the protection |

## How a post travels

1. Your page strips invisible tracking characters, makes a one-time key and solves a puzzle that needs 8 MB of memory, about a second on a normal computer, to slow down spam.
2. The post goes into a 6.7 KB packet with one encrypted layer for each stop.
3. Your page already sends such packets at random times, mostly empty. The post takes the place of the next one.
4. Each stop removes one layer, waits a random time and passes the rest on. Stops belong to different operators when enough exist. Otherwise several servers of one operator are used, which protects against one hacked server but not against that operator.
5. The last stop publishes the post. Nodes copy it from each other and check every signature themselves.
6. After 48 hours every honest node erases it.

Half of each public node's own dummy packets travel in a circle back to it. If they stop returning, it works out which nodes lose them and stops offering those to visitors.

A node that closes tells the others, and one that stops answering is left out after a few failed connections. If a post is still missing after 4 minutes, the page sends it again another way.

An open page uses about 3 to 4 MB of data an hour, because the empty packets never stop.

Reading works differently. Your page downloads the whole board, so the node cannot tell which posts interest you.

## How nodes talk to each other

```
your page --HTTPS or Tor--> node 1 ==Tor==> node 2 ==Tor==> node 3 --> board
                                                                         |
                                        every other node copies it <==Tor==
```

Tor carries the traffic. On top of it nodes use a small protocol of our own, called v5: plain HTTP requests to onion addresses, with signed JSON and fixed-size packets.

| Request | What it does |
|---|---|
| `GET /v5/node` | The node's signed description: identity key, address, current packet key, operator label. Valid for two hours |
| `GET /v5/nodes` | Other nodes it knows and trusts to answer |
| `POST /v5/nodes` | "I am here." The receiver calls that address back before believing it |
| `POST /v5/cell` | One packet of 6,711 bytes. The answer never says what was inside |
| `GET /v5/log` | New posts and withdrawals. Nodes ask up to eight others about every 5 seconds and check every signature |
| `POST /v5/leave` | "I am closing", signed |

What each layer is for:

| | Tor | Blurit |
|---|---|---|
| Hides a node's or visitor's internet address | Yes | Only from the later stops |
| Works at home without open ports or a domain | Yes | No |
| Hides when you posted | No. It is built to be fast | Random waits and constant empty packets |
| Keeps the board on many computers | No | Yes |

Each node starts its own Tor process and uses a separate circuit for each destination, replaced every hour. The packets are encrypted for each stop by Blurit itself, so a problem in Tor would not reveal their text.

**Exceptions:** a node started with `--url https://...` is reached at that address instead of an onion one, and `--no-tor` turns Tor off and shows your address to other nodes. The one-command installer uses neither.

## Run a node at home

One command. It needs no administrator rights, no Docker, no domain and no open ports. It downloads Node.js, Tor and Blurit, checks each one, starts your node and opens the page.

**Windows 10 or 11**, in PowerShell:

```powershell
irm https://raw.githubusercontent.com/varadTheDeveloper/blurit/swarm-v5/swarm/install.ps1 | iex
```

**Linux or macOS**, in a terminal:

```sh
curl -fsSL https://raw.githubusercontent.com/varadTheDeveloper/blurit/swarm-v5/swarm/install.sh | sh
```

**On a server without a screen,** such as an EC2 instance, use the same Linux command. The node then runs in the background, keeps running after you log out and starts again after a restart. The installer prints an onion address to open in Tor Browser on your own computer. No open ports or firewall changes are needed. Use `~/.blurit-node/blurit` with `status`, `stop`, `start`, `log` or `address`.

**On a normal computer,** keep the window open while you want your node to run. On Windows, start it again with the desktop shortcut. On Linux or macOS, run `~/.blurit-node/blurit`. Run the install command again to update. To remove it, see the commands under [Moderate your node](#moderate-your-node).

You can read the script before you run it. The macOS path has not been tested yet.

**With Docker instead:**

```sh
docker build -t blurit .
docker run -d --name blurit -v blurit:/data -p 127.0.0.1:8800:8800 blurit
```

A new node joins through the addresses in `seeds.json`. They matter only the first time: your node remembers other public nodes and can rejoin through any of them. Use `--seed` to choose your own, or `--no-default-seeds` to start a separate network.

Posts stay in memory by default, so turning the computer off leaves none on it. A restarted node copies them back from others. Use `--keep` to store them on disk.

After a node restarts, a Tor Browser that visited it earlier may hang on its address for a few minutes. Choose **New Identity** in Tor Browser, or wait. New visitors are not affected, and other nodes find it again by themselves.

## Open your node to normal browsers

A node can have a website address as well as its onion address. Both show the same board. You need a domain name and a Linux server with a public IP address.

1. Install the node with the one-command installer above.
2. Where you bought the domain, add a DNS record of type A that points to your server.
3. Open TCP ports 80 and 443 in your hosting company's firewall settings.
4. Run this with your own domain:

```sh
~/.blurit-node/blurit website board.example.org
```

It checks the domain and the ports from outside through Tor, installs a web server for your user, gets an HTTPS certificate and connects your node. It asks for administrator rights once, so that the web server may use ports 80 and 443. If something is missing, it says what, and your node stays as it was. Updates keep the website. `blurit website` shows whether it is open, and `blurit website off` closes it.

Visitors with a normal browser show their IP address to your server. The page tells them and offers the onion address.

### With your own web server

With Caddy, use this as the whole `Caddyfile`:

```
{
	admin off
	log default {
		include tls
	}
}
node.example.org {
	reverse_proxy 127.0.0.1:8801
}
```

Keep the `log` part. Without it, Caddy writes a visitor's IP address to its log whenever an error happens.

```sh
node blurit.js --web https://node.example.org --family my-name --keep
```

The proxy must use the next port, 8801, and not 8800. Only that door believes what the proxy says about a visitor, so nobody coming through Tor can invent addresses to get around the limits.

**Without Tor,** use `--url https://node.example.org` instead and proxy to port 8800. Other nodes then reach yours through that address.

Use the same `--family` on every node you own. It tells visitors not to treat your nodes as independent. Two nodes with one owner never hide anything from that owner, and the page counts them as one operator.

**With your own systemd unit,** add `KillMode=mixed`. Otherwise systemd stops Tor together with the node, which then cannot tell the others that it is closing.

## Moderate your node

| What you want | Linux or Mac | Windows, in PowerShell |
|---|---|---|
| See what your node is doing | `~/.blurit-node/blurit status` | `& "$env:LOCALAPPDATA\BluritNode\blurit.cmd" status` |
| See posts people reported | `~/.blurit-node/blurit flagged` | `& "$env:LOCALAPPDATA\BluritNode\blurit.cmd" flagged` |
| Hide a post on your node | `~/.blurit-node/blurit hide KEY` | `& "$env:LOCALAPPDATA\BluritNode\blurit.cmd" hide KEY` |
| Delete Blurit from your computer | `~/.blurit-node/blurit uninstall` | `& "$env:LOCALAPPDATA\BluritNode\blurit.cmd" uninstall` |

On Windows, use a new PowerShell window, not the black "Blurit node" one. From the source code, use `node blurit.js status`, `flagged` or `hide KEY`. `flagged` shows the complete line that hides each post. Scripts can add `--json` to `status` and `flagged`.

A report takes a few minutes to arrive and does not say who sent it. It goes only to the node whose page the reader had open. Hidden posts stay hidden after a restart: your node keeps their keys, without the text, until they expire. A page that was already open shows a hidden post until it is reloaded.

Each operator decides for their own node. Nobody can remove a post from all of them, and you are responsible for what yours shows.

## Check your copy

```sh
npm ci
node release.js verify
```

Every release is signed with this key. Compare it with the one the command prints:

```
dDe0H9ome3HOonWDKrAp9RBw6dUq9C40x8ofKerWmmk
```

## Check a node

```sh
node blurit.js audit https://node.example.org    # does it serve the real page?
node blurit.js page https://node.example.org blurit.html    # save the page as one file
```

## Help us find problems

See the [guide for security auditors](AUDIT.md) and [how to report a problem privately](SECURITY.md).

## Develop

```sh
npm test
npm run simulate
npm run stress      # 60 nodes, 30% hostile
```

| File | Job |
|---|---|
| `core.js` | Post records, proof of work, withdrawal |
| `cell.js` | Layered fixed-size packets |
| `route.js` | Node descriptors, route choice, sending schedule |
| `node.js` | The server: mixing, copying between nodes, discovery, limits |
| `store.js` | Local copy of the board |
| `net.js`, `tor.js` | Guarded outgoing connections and Tor |
| `website.js` | Adds a website to an installed node |
| `web/`, `page.js` | The page and its reproducible build |
| `simulate.js` | Attack on the timing design |
| `release.js` | Signs releases and checks copies |
| `stress.js` | Large network with hostile nodes |
