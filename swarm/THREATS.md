# What Blurit v5 protects, and what it does not

Read this before trusting the board with anything sensitive. No outside expert has reviewed this code. It is not certified for government or military use, and no software can honestly promise perfect anonymity.

## Who can learn what

| Who | Sees | Does not see |
|---|---|---|
| A reader | The text and a ten-minute time slot | Who sent it, which node they first contacted, or whether two posts share an author. A spy running many nodes may guess the last node |
| Your internet provider | That you use a Blurit node, unless you use Tor | Whether you posted. Packets have one size and follow a random clock |
| The first node | Your IP address, unless you use Tor | Your text, or whether a packet held anything |
| A middle node | The nodes before and after it | Your IP address and your text |
| The last node | The text | Your IP address |
| Someone who seizes a node | The public board, the node's identity key and its current packet keys | Visitor addresses, which are never stored. Packets recorded more than about 6 hours earlier |

This table needs at least three nodes run by different people. **If one operator runs every stop, that operator can connect an IP address to a post.** The page shows how many separate operators it can see. When there are too few, a route uses several servers of one operator. That limits what one hacked server or one hosting company learns. It does not limit that operator.

## Measured against a strong attacker

Run `npm run simulate` to repeat this. The attacker knows every setting, sees the exact time of every packet and always makes the best possible guess. Numbers are from 2,000 trials each.

| Visitors online | First and last operators work together | Internet provider watches everyone |
|---:|---:|---:|
| 1 | 100% | 100% |
| 2 | 66% | 60% |
| 10 | 21% | 15% |
| 50 | 5.6% | 3.1% |
| 200 | 1.7% | 0.9% |
| 1,000 | 0.4% | 0.3% |

With 10 people online a blind guess is already right 10% of the time. The delays do their job. **What limits anonymity is how many people are online**, and code cannot change that.

## Known weaknesses

1. **Repeated posts by one recognisable person.** If an attacker sees who is online and can tell that several posts share an author, it can rule people out over time. In the simulation, 4 linked posts identify a part-time visitor 12% of the time, 6 posts 71% and 8 posts 96%. Writing style is enough to link posts. Running your own node all day avoids this particular attack, because you are always online.
2. **Fake operators.** One person can run many nodes under many names. If 20% of operators are hostile and cooperating, both ends of about 4% of routes are hostile. Operators are grouped by domain and by what they declare, which an attacker can avoid. Pinned nodes (`--anchor`) limit what a lying first node can do, including one that shows each visitor a different node list.
3. **The web page itself.** The node you visit sends you the code. A dishonest one can send different code. `audit` compares a node's page with your copy, but a node could serve the real page to the auditor and another to you. A saved page or your own node removes this risk.
4. **Spam.** Each post costs a puzzle that fills 8 MB of memory, which takes away much of a graphics card's advantage. Someone with enough hardware can still flood the board until the rising work requirement makes posting hard for everyone. Accountless systems have no complete answer to this.
5. **Deletion is a request.** Honest nodes erase the text and refuse to take it back. Nobody can force a hostile node or a reader to delete a copy.
6. **Position in the route.** A packet shows how many layers remain, so the first node knows it is first.
7. **Background tabs.** Browsers slow down hidden tabs, which changes the packet rhythm. It reveals that the tab is hidden, not that you posted.
8. **Dropped posts.** A hostile stop can throw a packet away without a trace. Nodes send test packets in circles and stop offering stops that lose them, and the page tries up to four routes. With 30% of 60 nodes hostile, nodes that had finished testing published 40 of 40 posts on the first try. Untested nodes published 22 of 40, and 37 after four tries. Testing takes hours in a large network. A last stop that drops only certain texts is not detected by these tests, because it sees the text. If the first node is hostile, every try fails, so open a different node.
9. **Overloaded nodes.** Nodes leave out others that stop answering, so that posts do not get lost. An attacker who can knock honest nodes offline therefore pushes visitors towards the remaining ones. Refusing because of too much traffic does not count as being offline.
10. **First contact.** A new node trusts its first seed to introduce it to others. If that seed is hostile it can hide the real network. Use two or more seeds from different people.
11. **Home nodes over Tor.** A node you contact can tell that requests within the same hour came from one visitor, because they share a Tor circuit. It cannot tell who or where you are. Other nodes cannot link you to it.
12. **Your device.** Malware, a shared screen or a browser extension can read text before it is encrypted.

## Cryptography

- **Posts** use Ed25519 with a new key for each post.
- **Packets** use the X-Wing construction (X25519 and ML-KEM-768 together), HKDF-SHA-256 and ChaCha20-Poly1305. An attacker who records traffic now must break both X25519 and ML-KEM-768 to open it later.
- **Packet keys** live only in memory, are replaced about every 2 hours and are then destroyed.
- The libraries are the [noble](https://paulmillr.com/noble/) packages, pinned to exact versions. X-Wing is still an [IETF draft](https://datatracker.ietf.org/doc/draft-connolly-cfrg-xwing-kem/).

United States national security systems have their own rules, including FIPS-validated modules and different parameter sizes. This code does not meet them.

## Before anyone relies on this

1. An independent security review of the protocol and code.
2. At least five operators who do not know each other, in different countries.
3. Real use by many people at once.
4. More than one person able to sign releases. One key on one computer is a central point.
