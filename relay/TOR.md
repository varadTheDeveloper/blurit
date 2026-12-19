# Onion entry pilot

The [Tor Project setup guide](https://community.torproject.org/onion-services/setup/) describes mapping an onion virtual port to a local service. [torrc.example](torrc.example) is for a dedicated Linux Tor instance. It maps port 80 only to 127.0.0.1:8790. It turns off the SOCKS listener, so do not replace an existing shared torrc with this example.

The [onion transport check](TOR-CHECK.md) uses synthetic messages and disposable keys. Run it separately from a long-lived service.

## Operator preparation

1. Put the entry on a host separate from the publisher. Do not co-host administrative services or the publisher on the onion listener. Run the entry as an unprivileged service with ONION_ONLY=1, LOCAL_PROXY unset and ENTRY_PORT=8790. Use HTTPS to the publisher.
2. The onion profile uses a service-wide allowance of 24 requests with two tokens replenished per second and a maximum of 128 outstanding requests. This avoids treating all Tor users as one address. It cannot ensure fairness under sustained misuse. The web UI also spaces actions by 15 seconds.
3. Keep the hidden-service directory private and owned by the Tor service account. Its secret keys control the onion address. Keep them separate from the node signing key and encryption key. Never publish that directory.
4. For an offline syntax check with Tor installed, run the command below from the package directory.

```sh
tor -f torrc.example --DisableNetwork 1 --verify-config
```

Tor 0.4.9.11 under Ubuntu accepted the configuration in this test. No onion address was generated or advertised by the check.

## Live acceptance criteria for the operators

Review the Linux service paths, permissions, logs and network boundaries before enabling the service. After authorized publication, obtain its address from the hidden-service hostname file. With a separate Tor Browser and synthetic data, verify the following before any public announcement.

- The delivered page comes from the expected onion address. No request to the publishing site, external scripts or third-party resources occurs from the browser.
- Confirm that JavaScript and Web Crypto work with the chosen Tor Browser security settings. If they are unavailable, stop. The UI has no plaintext submission fallback.
- Verify that read, post and report actions work with multiple concurrent users. Confirm that the publisher receives only the entry's network connection.
- Check that admin, publisher and federation endpoints cannot be reached through the onion entry. Review proxy and service logs for identifying data.
- Test an entry outage and a gateway outage. The board must report uncertainty without automatically resubmitting user text.
- Document key custody, recovery and how to withdraw the onion service if needed.

Offline configuration checks cannot demonstrate Tor reachability, anonymity or resistance to correlation. Do not advertise this pilot as independently audited.
