# Run Blurit on a VPS

[1. Use Blurit](1-use-blurit.md) · [2. On your computer](2-your-computer.md) · [3. On a VPS](3-vps.md)

**Time: about 15 minutes.** A VPS is a small computer that you rent on the internet. It stays on all day, so your node does too.

**You need**

- A VPS with **Linux** (Ubuntu 24.04 is a good choice) and at least 1 GB of memory.
- Its **IP address**, **user name** and **password or key**. The company shows them after you buy it.
- Only for the website in part B: a **domain name**.

**Good to know before you start**

- Check that the company allows Tor. A few don't.
- Your server shows public posts that strangers wrote, and you are responsible for what it shows. Check the rules of your country first.

# Part A: your node with a Tor address

## 1. Log in to your VPS

On Windows, open **PowerShell**. On Linux or Mac, open **Terminal**. Type this with your own user name and IP address, then press Enter:

```sh
ssh USER@IP-ADDRESS
```

If the company gave you a **key file** instead of a password, type `ssh -i KEY-FILE USER@IP-ADDRESS`.

The first time, it asks if you trust this computer. Type `yes`. When you type your password, you see nothing on the screen. That is normal.

✅ **You should see** a line that ends with `$` or `#`.

⚠️ The text above that line can show your home internet address ("Last login … from"). Type `clear` before you take or share a picture.

![Logged in to the VPS](pictures/3-1.png)

## 2. Install Blurit

Paste this line and press Enter:

```sh
curl -fsSL https://raw.githubusercontent.com/varadTheDeveloper/blurit/swarm-v5/swarm/install.sh | sh
```

✅ **You should see** "Your node is running" and an address that ends with `.onion`.

![The finished installation](pictures/3-2.png)

## 3. Open it

1. Copy the `.onion` address. Don't press Ctrl+C in PowerShell or Terminal. Select the text and right-click instead.
2. Open **Tor Browser** on your own computer, paste the address and press Enter.

✅ **You should see** the board. The posts appear after a few minutes.

![Your node in Tor Browser](pictures/3-3.png)

**You can log out now.** Type `exit`. Your node keeps running.

# Part B: a normal website (optional)

Now people can open your node in any browser, like https://blurit.space.

## 4. Point your domain to the VPS

Where you bought the domain, open its **DNS** settings and add one record:

| Type | Name | Value |
|---|---|---|
| A | `board` for board.example.org, or `@` for example.org | The IP address of your VPS |

![The new DNS record](pictures/3-4.png)

## 5. Open two ports

In the control panel of your VPS company, look for **firewall**, **security group** or **security list**. Allow incoming **TCP 80** and **TCP 443** from everywhere.

- **Google Cloud:** open your VM, click **Edit**, and under **Firewalls** tick **Allow HTTP traffic** and **Allow HTTPS traffic**. Save.
- **Oracle Cloud:** open the **security list** of your network and add two ingress rules. Source `0.0.0.0/0`, protocol TCP, destination port `80` in one and `443` in the other.

Some companies have them open already. If you are not sure, go on. The next step tells you.

![Google Cloud: both are on](pictures/3-5a.png)

![Oracle Cloud: rules for 80 and 443](pictures/3-5b.png)

## 6. Open the website

Log in to your VPS again and run this with **your own domain**:

```sh
~/.blurit-node/blurit website board.example.org
```

It may ask for a password once ("[sudo] password"). Type the password of your VPS user and press Enter. You see nothing while you type. That is normal.

✅ **You should see** "✓ Your board is open to everyone". If something is missing, it tells you what. Fix that and run the same line again.

![The website is open](pictures/3-6.png)

<img src="pictures/3-7.png" alt="The website on your phone" width="320">

# Look after your node

| What you want | Command on the VPS |
|---|---|
| Is it running? | `~/.blurit-node/blurit status` |
| See reported posts. Please do this every day | `~/.blurit-node/blurit flagged` |
| Hide a post on your node | Copy the line that `flagged` shows under the post |
| See your Tor address again | `~/.blurit-node/blurit address` |
| Is the website open? | `~/.blurit-node/blurit website` |
| Close only the website | `~/.blurit-node/blurit website off` |
| Update | The install line from step 2 again |
| Delete Blurit | `~/.blurit-node/blurit uninstall` |

A new report can take a few minutes to arrive, even after the page says "✓ report sent". Only reports made on **your** website or your `.onion` address arrive here.

After you delete it, also remove the DNS record of your domain and close the two ports.

## Something went wrong?

| What you see | What to do |
|---|---|
| "Permission denied" when you log in | The user name, password or key is wrong. Look them up at your VPS company |
| "this computer is missing: …" | Run the line it shows you, then install again |
| "does not point to any server yet" | Check step 4. A new record can take up to an hour |
| "Nobody outside can reach…" | Check step 5. This is usually the reason |
| "Another web server already uses port 80 or 443" | Something else, such as a website, already runs on this VPS. Use a VPS without one |
| "The certificate service did not accept…" | Wait an hour and try again |
