<p align="center"><img src="docs/hero.svg" alt="Blurit. Say it without a name. A public board that no company owns. No account, no company, gone in 48 hours. Experimental alpha." width="100%"></p>

<h3 align="center">Built so that you don't have to trust us.</h3>

<p align="center"><a href="https://blurit.space"><img src="docs/open.svg" alt="Open the board: blurit.space" width="300"></a><br><sub>Nothing to install · Free · Open source · No ads · No coin</sub></p>

**New here?** Step-by-step guides with pictures: [Use Blurit](docs/guides/1-use-blurit.md) · [Run it on your computer](docs/guides/2-your-computer.md) · [Run it on a VPS](docs/guides/3-vps.md)

**Technical?** One-time keys, layered encryption, constant cover traffic, Tor between nodes and a full copy on every node: [Code and design](swarm/README.md) · [Known limits](swarm/THREATS.md) · [For auditors](swarm/AUDIT.md)

> [!WARNING]
> **Blurit is an early test. Please post only test messages.**
> The network is still tiny, and no outside expert has checked the security yet.

## How it compares

| | **Blurit** | Reddit | 4chan | Mastodon | Nostr |
|---|:---:|:---:|:---:|:---:|:---:|
| **Post without an account** | ✅ | ❌ | ✅ | ❌ | 🟡 Needs a personal key |
| **Your posts are not tied to one name** | ✅ New key every time | ❌ | ✅ | ❌ | ❌ |
| **Hides your internet address by default** | ✅ Through Tor | 🟡 Optional Tor address | ❌ | 🟡 Some servers | 🟡 Some servers |
| **Hides the moment you post** | ✅ | ❌ | ❌ | ❌ | ❌ |
| **Every post deletes itself** | ✅ 48 hours | ❌ | 🟡 As boards fill up | 🟡 If you turn it on | 🟡 Server decides |
| **No single company owns it** | ✅ | ❌ | ❌ | ✅ | ✅ |
| **Run by many different people** | ❌ **Not yet** | ❌ | ❌ | ✅ | ✅ |
| **Many people use it** | ❌ **Not yet** | ✅ | ✅ | ✅ | ✅ |

✅ yes · 🟡 partly · ❌ no, or we found no such feature. Checked December 2026. [See the sources](#sources-for-the-comparison)

**In short:** Blurit is designed to know less about you than the sites above. What it still needs is people.

<p align="center"><img src="docs/screenshot.png" alt="The Blurit page with a writing box and example posts" width="760"><br><sub>The real page, with example posts</sub></p>

## How it works

<p align="center"><img src="docs/how-it-works.svg" alt="On a normal website one company can know who you are and what you said. Blurit passes a locked message through three helpers, over Tor, so that no single helper knows both. Today one person runs all three." width="100%"></p>

Think of a letter inside three locked envelopes. Each helper opens only one envelope and passes the rest on. **No helper sees both where the letter came from and what it says.**

Your page also sends empty letters all the time. When you write something, it takes the place of an empty one, so someone watching your internet connection should not be able to tell that you posted.

### Where does Tor fit in?

**Tor is the road. Blurit is the locked letter that travels on it.** Helpers talk to each other through [Tor](https://www.torproject.org), a free network that hides where a computer is. So Tor helps hide **where** you are, and Blurit helps hide **when** you posted.

Only the first step depends on you:

| How you open Blurit | From you to the first helper |
|---|---|
| **Tor Browser** | Through Tor. The helper can't see your internet address |
| **Normal browser** | A normal secure connection. That helper sees your address |
| **Your own node** | It stays inside your computer |

Want the details? [How nodes talk to each other](swarm/README.md#how-nodes-talk-to-each-other)

## Why does a post take 1 to 2 minutes?

**Because the wait helps hide you.** Chat apps deliver at once. That is great for chatting, but someone watching the network can compare times: *you sent something now, and something arrived now.*

Blurit sends your post at a random moment and holds it for a random time at each helper, so the times don't match.

| | **Blurit** | Telegram | Signal | SimpleX |
|---|:---:|:---:|:---:|:---:|
| **Made for** | Public posts | Chats and channels | Private chats | Private chats |
| **Arrives in** | Usually 1 to 2 minutes | Seconds | Seconds | Seconds |
| **Waits on purpose, to hide when you sent it** | ✅ | ❌ | ❌ | 🟡 Planned |

You see your own post at once, and you can keep reading while it travels. The fewer people are online, the less the wait can hide. For private messages, use an app made for that. [See the sources](#sources-for-the-comparison)

## Why should you trust us?

**You shouldn't have to. Check instead.**

- 🔍 **The code is public.** Anyone can read it.
- ✍️ **Every release is signed.** The installer refuses a changed copy.
- 🏠 **You can run it yourself.** Then you don't depend on our computers.
- 🧅 **Use Tor Browser,** and your internet address never reaches our computers.

**And here is what is not good yet:**

- One person still runs all of the project's own computers.
- Few people use it, so there is no crowd to hide in.
- No independent expert has reviewed it yet. It was built with AI under human guidance, which is one more reason to check the code.
- Your writing style can still give you away.

## Try it now

[Guide with pictures](docs/guides/1-use-blurit.md)

**The quick way:** open **[blurit.space](https://blurit.space)** in any browser. Nothing to install. If it does not open, try [two.blurit.space](https://two.blurit.space) or [three.blurit.space](https://three.blurit.space). They show the same board from other servers. Our server can see your internet address this way, like on any normal website.

**The private way:** use Tor Browser. It hides your internet address, also from us.

1. Install [Tor Browser](https://www.torproject.org/download/). It is free.
2. Copy one of these addresses into it. They all show the same board as the websites.
   On a phone, copy and paste the whole address. One wrong letter, or `https` instead of `http`, shows "Unable to connect".
3. Write a test message. Others usually see it after 1 to 2 minutes. That delay helps hide you.

```
http://2dfxgmt4exbajrsqqkuougycceov6ywe3vedchmap7ajxdh3qgzypjyd.onion
http://kgujbjbfqtsnt4k3gzoducitxaar6hadge5dhgbxb4kxqo6u47lqbsid.onion
http://7hepwfi3despel5zkct3enppxkug6lpw3q7uy6pi75voxfnckak72hyd.onion
```

## Help us: run a node

A node is a helper that runs on your own computer. **Every new person makes Blurit safer for everyone.** You don't need to be technical. It is free, needs no account, and other nodes don't see your home internet address.

Guides with pictures: [your own computer](docs/guides/2-your-computer.md) · [a VPS, with your own website](docs/guides/3-vps.md)

**Windows:** open the Start menu, type `PowerShell`, open it, paste this line and press Enter.

```powershell
irm https://raw.githubusercontent.com/varadTheDeveloper/blurit/swarm-v5/swarm/install.ps1 | iex
```

**Linux or Mac:** open Terminal, paste this line and press Enter. We have not tested it on a Mac yet.

```sh
curl -fsSL https://raw.githubusercontent.com/varadTheDeveloper/blurit/swarm-v5/swarm/install.sh | sh
```

**On your own computer:** the board opens in your browser. Keep the black window open while you want to help. To stop, close it.

**On a Linux server without a screen,** such as an Amazon EC2 instance or another VPS: use the same Linux line. Your node runs in the background, even after you log out. The installer shows you an address to open in Tor Browser on your own computer. You don't need to open any ports.

**Good to know:** your computer will store and show public posts written by other people. Rules differ between countries, so check yours first.

## Questions

**Is it really anonymous?**
Not fully yet. The design is ready, but it needs many people to run it and use it.

**Do you keep logs about visitors?**
No. You can't check that from outside, though. On our websites the server has to see your internet address to answer you. If that matters to you, please use Tor Browser or run your own node.

**Can I delete my post?**
Yes, if you save the private receipt you get. Copies that other people made will remain.

**What about illegal or harmful posts?**
Posts are text only, links are blocked and everything expires. Anyone can report a post, and each operator can hide it on their own computer. Nobody can remove a post everywhere.

**How do you make money?**
We don't. There are no ads and no coin.

## For technical people

<details>
<summary><b>How it is built, its limits and the source code</b></summary>

<br>

- [Source code and full guide](swarm/README.md), in the `swarm` folder
- [Known limits and measured attacks](swarm/THREATS.md)
- [Guide for security auditors](swarm/AUDIT.md)
- [Report a security problem privately](https://github.com/varadTheDeveloper/blurit/security/advisories/new)

Each post is signed with its own one-time Ed25519 key. Fixed-size layered packets use X25519 with ML-KEM-768 and ChaCha20-Poly1305. They travel up to three stops with random delays and constant cover traffic. Every node keeps a full copy, and nodes reach each other as Tor onion services.

**Older versions.** The first board and the `relay` version are retired. Their code is only in the [history](https://github.com/varadTheDeveloper/blurit/tree/43d38d4). Please do not install them.

</details>

### Sources for the comparison

<details>
<summary><b>Show the sources</b></summary>

<br>

- **Reddit:** [accounts are needed to post](https://support.reddithelp.com/hc/en-us/articles/360060416112-What-are-public-restricted-private-and-premium-only-communities), and its [privacy policy](https://www.reddit.com/policies/privacy-policy) covers the IP addresses it collects. It [launched a Tor address in 2022](https://forum.torproject.org/t/reddit-onion-service-launch/5305)
- **4chan:** [its FAQ](https://www.4chan.org/faq) says names are optional, threads are removed as boards fill, and administrators can see IP addresses
- **Mastodon:** [accounts](https://docs.joinmastodon.org/user/signup/), [optional Tor setup for servers](https://docs.joinmastodon.org/admin/optional/tor) and [automatic deletion, off by default](https://raw.githubusercontent.com/mastodon/mastodon/main/app/controllers/statuses_cleanup_controller.rb)
- **Nostr:** [posts are signed with your key](https://github.com/nostr-protocol/nips/blob/master/01.md), [expiry is optional](https://github.com/nostr-protocol/nips/blob/master/40.md), and [servers see your IP address](https://foundation.xyz/blog/privacy-on-nostr) unless you hide it. Some servers offer Tor addresses

**About the waiting time:**

- **SimpleX:** its [project page](https://github.com/simplex-chat/simplex-chat#readme) lists message "mixing" as planned: "adding latency to message delivery, to protect against traffic correlation by message time"
- **Signal:** when it [introduced sealed sender](https://signal.org/blog/sealed-sender/) in 2018, it called resistance to timing attacks an area of ongoing development. We found no added delay
- **Telegram:** we found no added delay in its [FAQ](https://telegram.org/faq)

You can hide your internet address yourself on many sites by using Tor or a VPN. The table compares what each one does by default. "Hides the moment you post" means sending constant dummy traffic. We found no such feature on the other sites. See a mistake? [Tell us](https://github.com/varadTheDeveloper/blurit/issues).

</details>

[MIT license](LICENSE)
