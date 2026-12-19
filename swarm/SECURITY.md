# Reporting a security problem

Please do not open a public issue for something that could expose people.

1. Open [a private report on GitHub](https://github.com/varadTheDeveloper/blurit/security/advisories/new). Only the maintainers can read it.
2. Say what an attacker can do, which version you used and how to repeat it.
3. Use your own node or a private network (`--network my-test --no-default-seeds`) for experiments. Please do not attack other people's nodes or try to identify real users.

This is a small volunteer project. We aim to answer within 7 days and will credit you if you want. There is no bug bounty.

**In scope:** anything in `swarm/`. Most valuable are ways to link a post to a person, forge or revive a post, delete someone else's post, crash or take over a node, or make a node contact an address it should not.

**Already known:** the limits listed in [THREATS.md](THREATS.md). A cheaper or stronger version of one of those is still worth reporting.
