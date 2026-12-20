# Help Blurit

You don't need to be a programmer.

- **Try it** and [tell us what confused you](https://github.com/varadTheDeveloper/blurit/issues). One sentence is enough.
- **Run a node** [on your computer](../docs/guides/2-your-computer.md) or [on a VPS](../docs/guides/3-vps.md). More independent people make Blurit safer for everyone.
- **Check the security.** Start with the [guide for auditors](../swarm/AUDIT.md). Send problems [privately](SECURITY.md).

Issues on GitHub are public and show your GitHub name. Don't write anything there that should stay anonymous.

## Change the code

The code is in `swarm/`. You need Node.js 24.7 or newer.

```sh
cd swarm
npm ci
npm test
```

- For a bigger change, please open an issue first.
- Keep changes small, and add a test for new behavior.
- Don't edit `RELEASE.json`. The maintainer signs each release.
- Use a private network for experiments: `node blurit.js --network my-test --no-default-seeds`
