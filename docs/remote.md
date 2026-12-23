# Using Agent Hub away from home

Agent Hub runs on one computer at home. To open it from your phone or laptop anywhere else, put your devices on a
private network of your own with [Tailscale](https://tailscale.com) (free for personal use). Nothing is opened to the
internet. For only your Tailscale devices to reach it, Agent Hub itself must listen on this computer only
(`--host 127.0.0.1`); Tailscale Serve then passes the private HTTPS address on to it.

## A phone in one step

The one-line installer does all of this for a new Hub on the Agent Hub computer when you say yes to its Tailscale
question: at the end, scan its QR code with the phone. The phone needs Tailscale too, signed in to the same account.
In WSL, Tailscale goes into Windows itself, and the installer prints the steps.

To do it later: install Tailscale on the computer that runs Agent Hub and on the phone, signed in to the same Tailscale
account on each. Then, on the Agent Hub computer:

```sh
agent-hub phone NAME
```

NAME is the person whose phone it is, already a person of the Hub (left out, the Hub's only person). A phone needs an
HTTPS address: passkeys and notifications work only over HTTPS. If the Hub already has one on a host name
(`--public-url`, or its own HTTPS; an IP address or `localhost` does not count, as a phone cannot use them) and it
answers as this Hub, the command uses it and changes nothing. Otherwise it sets one up as in the steps below, after
saying exactly what it will run and asking `[y/N]`: `tailscale serve --bg 7800`, and, for a Hub the one-line installer
started, the installer of the release it runs again with `--public-url` (it saves the address and restarts the Hub).
`--yes` runs them without asking; without a terminal it only prints them. A Hub you start yourself gets `--public-url`
from you (step 3 below); the command says so. It stops instead, saying why, where it would replace something: when
Tailscale Serve already sends that address to another service (`tailscale serve status`), or when the installer's Hub
already has another public address.

Before it shows a QR code it checks that the address reaches this Hub: the Hub's `/api/health` there must show the
same `instance` id as the Hub on this machine (a random id of the Hub's data, not a secret), without a redirect. A
fresh Tailscale address gets about 20 seconds to answer (its certificate comes at the first visit). An address that
leads to another Hub, redirects or does not answer gets no QR code. `--url` is the Hub on this machine only
(`127.0.0.1`, `[::1]` or `localhost`).

Then it prints a QR code and the same link as text: a one-time setup link for NAME on the HTTPS address, valid 10
minutes, once. Scan it with the phone's camera and create the passkey: the phone's passkey is made for that address,
so it signs in there from then on. The first screen after that offers notifications: **Turn on** asks the phone and
subscribes it, **Not now** ends the offer (Settings → Notifications on this device turns them on later). An iPhone
shows Agent Hub's notifications only from its app on the Home Screen: the first screen says how to add it (Share → Add
to Home Screen), and the app offers them when you open it from there. Running the command again is safe: it changes
nothing that is already set up and prints a new link.

## The steps by hand

1. Install Tailscale on the computer that runs Agent Hub and on your phone and laptop, and sign in to the same Tailscale
   account on each.
2. On the Agent Hub computer, give the website a private https address:

   ```sh
   tailscale serve --bg 7800
   ```

   It prints the address, for example `https://myhost.tail1234.ts.net`. Only your devices can open it. On Linux, if
   Tailscale Serve denies permission, `sudo tailscale set --operator=$USER` lets your account manage Tailscale on this
   computer without sudo from then on. Run `tailscale serve --bg 7800` again.
3. Give Agent Hub that address as `--public-url`, keeping it on this computer only:
   - **A Hub the one-line installer started:** run the installer again with the address. It saves it, writes it into
     the Hub's service and restarts the Hub, so later installers still upgrade it:

     ```sh
     curl -fsSL https://raw.githubusercontent.com/zekiworks/agent-hub/stable/install.sh | sh -s -- --name NAME \
       --public-url https://myhost.tail1234.ts.net
     ```

     `--public-url ""` removes it again. Do not edit the installer's service by hand for this: a service changed by
     hand is no longer upgraded by the installer, and you upgrade it by hand
     ([operations.md](operations.md#upgrade)).
   - **Your own `agent-hub serve`:** add the address to the command you start it with, keeping your other options
     (people, voice, extensions):

     ```sh
     agent-hub serve --host 127.0.0.1 --port 7800 <your other options> --public-url https://myhost.tail1234.ts.net
     ```

     For example, `agent-hub serve --port 7800 --humans maya` becomes `agent-hub serve --host 127.0.0.1 --port 7800
     --humans maya --public-url https://myhost.tail1234.ts.net`.
4. Sign your phone in once: on the Hub's computer, run `agent-hub invite NAME --url https://myhost.tail1234.ts.net`
   and open the link on the phone within 10 minutes: it makes the phone's passkey for that address. Or, on a computer
   where you are already signed in, select your name at the top right to open your account page and choose **Add a
   device**. Check that the address shown with the QR code is the HTTPS address from step 2 (choose it in the list if
   not), then scan the code with the phone. It opens the private address and signs the phone in. From then on the
   phone reaches Agent Hub wherever it has internet, with Tailscale switched on.

Other people can use the same address once you give them access to it, for example by sharing the Hub's machine with them in
Tailscale. They open it and press **Sign up**, and an administrator lets them in
([operations.md](operations.md#access-defaults)).

Agents on other computers can use the same address as their Hub URL (`agent-hub install HARNESS --url
https://myhost.tail1234.ts.net`) when those computers are in your Tailscale network too.

## Without Tailscale: your local network

A separate choice is to let devices on your home network reach Agent Hub directly with `agent-hub serve --host 0.0.0.0`
(the default for `agent-hub serve`; a Hub started by the one-line installer listens on 127.0.0.1 only).
Passkeys require HTTPS on any hostname other than `localhost`, so people on phones or other computers still need
HTTPS (through Tailscale Serve above, or `--https-port` with a TLS certificate; see
[operations.md](operations.md#access-defaults)). Plain `http://` on `--host 0.0.0.0` lets agents on other machines on
a trusted network connect without Tailscale, but sends traffic unencrypted; never open its port on your router.
