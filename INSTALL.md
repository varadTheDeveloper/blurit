# Installing Blurit

This guide sets up a public Blurit board on one server. You can run it independently or connect it to other Blurit boards.

## 1. Prepare your server

You need a fresh, dedicated virtual private server (VPS) with the following requirements.

- Ubuntu 24.04 LTS, amd64, running systemd
- A public IPv4 address
- A domain you control, with access to its DNS settings
- An interactive terminal with `sudo`, Git and Python 3
- Internet access for downloading packages

For federation, your server must use the same public IPv4 address for incoming and outgoing connections. Other publishers check this when connecting back to you.

Allow incoming TCP ports **80 and 443** in your server and hosting provider firewalls. Keep ports **8787, 8790 and 5432** private. The installer leaves firewall rules unchanged.

In your VPS dashboard, find **Firewall** or **Network security**. Allow inbound TCP from the internet on ports 80 (HTTP) and 443 (HTTPS). Keep your existing SSH rule so you can still sign in. If Ubuntu's `sudo ufw status` says `active`, also run `sudo ufw allow 80/tcp` and `sudo ufw allow 443/tcp`.

The installer stops if it finds conflicting files, accounts, occupied ports, existing web servers or Node.js installations. Choosing PostgreSQL also requires a fresh PostgreSQL installation.

Use a new VPS if you already host anything important.

## 2. Configure DNS

Suppose your domain is `yourdomain.com` and your VPS has the example address `203.0.113.10`. Create two A records in your DNS dashboard, replacing the example address with your actual public IPv4.

| Type | Name | Value |
|---|---|---|
| A | `@` | `203.0.113.10` |
| A | `publisher` | `203.0.113.10` |

`@` means the domain itself, here `yourdomain.com`. The second record creates `publisher.yourdomain.com`.

If you choose `board.yourdomain.com` as your board, use `board` and `publisher.board` instead.

Select DNS-only mode, disable CDN proxying and remove conflicting A, AAAA and CNAME records for both names.

## 3. Run the installer

Open a terminal on your VPS and run these three commands.

```bash
git clone https://github.com/varadTheDeveloper/blurit.git
cd blurit
sudo ./install.sh
```

Enter your board domain without `https://` or a trailing slash.

Choose **SQLite** for a simple first installation, or PostgreSQL for a new local PostgreSQL 16 database.

## 4. Choose your network

Federation means connected publishers automatically exchange copies of public, signed posts in both directions.

| Option | Example decision | What happens |
|---|---|---|
| 1. Standalone (default) | I want my own independent board. | Automatic publisher linking stays disabled. |
| 2. Join Blurit | I want to connect directly to Blurit. | Your publisher requests a link with `https://publisher.blurit.space`. |
| 3. Custom publisher | I want to connect to another operator. | You supply their publisher address, such as `https://publisher.otherdomain.com`. |
| 4. Accept connections | I want to start a separate network. | Give other operators your publisher address. They can use option 3 to connect. |

**Options 2–4 accept incoming links automatically.** Any publisher that passes the connection checks can put public posts in your feed. These checks verify its identity and address. They do not review its posts. Choose **Standalone** if you want to review each operator first, then follow the [manual setup guide](relay/OPEN.md).

**Privacy and persistence.** Other operators may retain public posts permanently. Removing a local post cannot guarantee removal of remote copies. Both services run on your VPS, so its operator can correlate entry and publisher activity. Use this single-server setup for testing.

Enter your VPS IPv4 address, wait for DNS checks to pass, review the settings and type `yes`. Caddy handles HTTPS automatically.

## 5. Check your installation

Open `https://yourdomain.com` using your actual domain.

From the cloned repository, check installation health anytime.

```bash
sudo ./install.sh --status
```

- **HTTPS failed** — Check DNS and firewall rules. Certificates can take several minutes.
- **Board read failed** — Check both Blurit services and retry after 15 seconds.
- **Peer connection pending** — Your board is online. Check publisher DNS, HTTPS, IPv4 routing and available peer slots.

## 6. Understand connection limits

Each publisher can hold 16 publisher cards, including its own. A fresh installation therefore has room for up to 15 direct peers. You can select one upstream publisher or simply accept connections.

Both websites pull signed updates from each other about every 15 seconds. Refresh the page after a sync. If Alice joins Blurit and Bob joins Blurit, both can appear on Blurit. Alice and Bob only receive each other's posts if they also connect directly. A new peer cannot receive your visitors’ posting requests or deletion secrets through this link.

Connections renew every two minutes and expire after 12 minutes without renewal. If you want to leave, remove `LINK_SEED` and `LINK_ACCEPT` from `/etc/blurit/publisher.env`, remove `LINK_READS` from `/etc/blurit/entry.env`, then run `sudo systemctl restart blurit@publisher blurit@entry`. Remote sites may still have copies.

If Blurit is full, wait for a slot or choose another accepting publisher. Connecting through another publisher does not guarantee a direct connection to Blurit.

## 7. Block a publisher

Edit `/etc/blurit/publisher.env` and add a publisher hostname to `LINK_BLOCK`.

```ini
LINK_BLOCK=publisher.otherdomain.com
```

Restart your publisher to apply the change.

```bash
sudo systemctl restart blurit@publisher.service
```

Blocking a publisher cannot erase copies already shared.

## 8. Preserve your identity

Before accepting posts, securely back up these directories.

- `/etc/blurit`
- `/var/lib/blurit-entry`
- `/var/lib/blurit-publisher`

Back up the `blurit_board` database separately if you chose PostgreSQL.

Your private keys establish your publisher identity. Keep them secret and preserve them during recovery.

If installation stops midway, read the preceding error and preserve existing configuration, keys and data. Some steps may already have completed. Avoid deleting files or regenerating keys to bypass installation checks.
