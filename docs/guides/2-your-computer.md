# Run Blurit on your own computer

[1. Use Blurit](1-use-blurit.md) · [2. On your computer](2-your-computer.md) · [3. On a VPS](3-vps.md)

**Time: 5 to 10 minutes. Free. No account.**

Your computer becomes a **node**: one of the computers that keep Blurit alive. You get your own copy of the board, and you help hide everyone who uses it.

**Good to know before you start**

- You need Windows 10 or 11, a Linux computer or a Mac. We have not tested it on a Mac yet.
- **Install it only once per computer.** If you have Ubuntu inside Windows, follow only the Windows part.
- You don't need a public IP address, a domain or any change to your router.
- Other people can't see your home internet address.
- Your computer stores and shows public posts that strangers wrote. Rules differ between countries, so check yours first.

**Choose your part:** [Windows](#windows) or [Linux and Mac](#linux-or-mac). You need only one of them.

## Windows

### 1. Open PowerShell

1. Press the **Windows key** on your keyboard.
2. Type `PowerShell`.
3. Click **Windows PowerShell**. Don't choose "Run as administrator".

![PowerShell in the Start menu](pictures/2-1.png)

✅ **You should see** a window with a line that ends with `>`.

![The empty PowerShell window](pictures/2-2.png)

### 2. Install Blurit

Copy this line, paste it into the window (right-click pastes) and press **Enter**:

```powershell
irm https://raw.githubusercontent.com/varadTheDeveloper/blurit/swarm-v5/swarm/install.ps1 | iex
```

It downloads everything and checks that it is genuine. This takes a few minutes. Don't close the window.

✅ **You should see** "Genuine Blurit" and then "Installed."

![The finished installation](pictures/2-3.png)

### 3. Your node starts by itself

Two new things open:

- **A black window called "Blurit node".** This is your node. Keep it open, or minimize it with **—**. Closing it turns your node off.
- **The board in your browser.** You can read and write there.

✅ **You should see** "Your node is running." in the black window, and "your node + … others" at the bottom of the board.

![The black window](pictures/2-4.png)

![The board on your computer](pictures/2-5.png)

### 4. Start it again later

Press the **Windows key**, type `Blurit node` and press **Enter**. There is also a **Blurit node** shortcut on your desktop.

![Blurit node in the Start menu](pictures/2-6.png)

### 5. More commands

Use a new PowerShell window, not the black "Blurit node" one. Copy the whole line, including the `&`.

**See posts that people reported on your node:**

```powershell
& "$env:LOCALAPPDATA\BluritNode\blurit.cmd" flagged
```

✅ **You should see** "No reported posts on this node." or a list.

Only reports made on **your** page (http://127.0.0.1:8800 or your `.onion` address) arrive here. A report made on blurit.space goes to the owner of blurit.space. A new report can take a few minutes to arrive.

**Hide a reported post:** under each post in the list is a complete line that ends with `hide` and a long key. Copy that whole line, paste it and press Enter.

✅ **You should see** "Hidden on this node." Other nodes still show the post.

**Update:** close the black window, then run the install line from step 2 again.

### 6. Delete Blurit

1. Close the black "Blurit node" window.
2. Run this in PowerShell, type `yes` and press Enter:

```powershell
& "$env:LOCALAPPDATA\BluritNode\blurit.cmd" uninstall
```

✅ **You should see** "Done. Blurit is gone from this computer."

![Blurit deleted](pictures/2-7.png)

## Linux or Mac

**On Windows? Skip this part,** even if you have Ubuntu inside Windows.

Open **Terminal**, paste this line and press Enter:

```sh
curl -fsSL https://raw.githubusercontent.com/varadTheDeveloper/blurit/swarm-v5/swarm/install.sh | sh
```

The board opens in your browser. Keep the Terminal window open while your node should run.

| What you want | Command |
|---|---|
| Start it again | `~/.blurit-node/blurit` |
| See reported posts | `~/.blurit-node/blurit flagged` |
| Hide a post | Copy the line that `flagged` shows under the post |
| Update | The install line again |
| Delete Blurit | Close its window, then `~/.blurit-node/blurit uninstall` |

## Let a friend open your node

In the black window, copy the address after **Public**. It ends with `.onion`. Your friend opens it in Tor Browser. It works while your node is running.

## Something went wrong?

| What you see | What to do |
|---|---|
| "Close your running Blurit node first" | Close the black window, then install again |
| "Port 8800 is in use" | Blurit is already running. Look for its black window |
| "Tor did not connect in time" | Check your internet and start it again. Some networks block Tor |
| "~/.blurit-node/blurit is not recognized" | That is the Linux command. Use the Windows one from step 5 |
| The browser did not open | Open http://127.0.0.1:8800 yourself |
