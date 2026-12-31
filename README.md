# Crispr Linux Instances

Gives every student a small Linux machine of their own, reached by SSH and by nothing else. Many of them share one server, so most of this code is about keeping them apart.

It is a **backend without pages**. A portal decides who may rent what and calls this service over HTTP; the service makes, watches, stops and deletes the machines with [Incus](https://linuxcontainers.org/incus/).

```mermaid
flowchart LR
  portal[Portal] -- "HTTPS + short-lived token" --> svc
  student[Student] -- SSH --> jump
  subgraph host[One Debian server]
    svc[This service] --> db[(PostgreSQL)]
    svc -- "local socket" --> incus[Incus]
    incus --> a & b & jump
    jump[Jump host] -- "only the student's own machine" --> a[Machine A]
    jump --> b[Machine B]
  end
  svc -. "state changed" .-> mq[(RabbitMQ)]
  a & b -- "public internet only" --> net((Internet))
```

Built with TypeScript, Fastify, PostgreSQL and Bash.

## Try it on a laptop

You need Node 22, and Podman or Docker for a throwaway database.

```sh
npm ci
npm run demo              # rent, look, stop, start, delete: every call and its answer
dev/test-pg.sh stop
```

The demo runs the real service with a pretended Incus, so **no machine is made**. For real machines on a Linux laptop with KVM, `dev/test-machine.sh` makes a throwaway Debian VM and installs everything in it with the same scripts as on a server (4 GB of memory, up to 30 GB of disk, 30 to 60 minutes, most of it for the images of eight systems):

```sh
dev/test-machine.sh create     # needs qemu and genisoimage, no root
dev/test-machine.sh install
dev/test-machine.sh rehearsal  # rents a machine, logs in, breaks things and repairs them
dev/test-machine.sh destroy
```

## How it works

- **One file decides what a student may do:** [`src/incus/policy.ts`](src/incus/policy.ts) holds the limits, the restrictions, the network rules and the check of SSH keys. Start reading there.
- **A machine** is an unprivileged container with a range of user ids of its own and limits for CPU, memory, processes, disk size, disk speed and network speed. Students are root inside.
- **Each student has an Incus project** with totals for all their machines. Incus itself refuses privileged machines and host paths there, whatever this service sends.
- **Network:** no traffic between students, no borrowed addresses, no way to the server or to private networks. Out to the public internet, minus the ranges you name. The mail ports 25, 465 and 587 are shut, so nobody can send spam from your address; the setting `DENY_PORTS` changes that. In: only through the jump host, where each key opens that student's own machines and no shell.
- **A guard** ([`deploy/walls.sh`](deploy/walls.sh)) watches the firewall rules. If something removes them, it blocks the student network, restores the rules, and only then opens it again.
- **Nothing is half done.** The wish is stored first; a loop finishes what a crash interrupted. Repeating a call is harmless, and a deleted id never comes back.
- **Not oversold.** Plans may promise 80 % of memory and disk, and there is a maximum number of machines. Then the answer is "full".
- **Eight systems to choose from:** see below. [`src/systems.ts`](src/systems.ts) holds what differs between them; the walls, the limits and "no key: no login" are the same for all.
- **Sleep:** a machine nobody uses for 30 minutes is stopped and gives its memory back. The files stay, and a start wakes it.
- **Abuse:** machines that look like mining or scanning are reported to the admins. The service never stops one by itself.

### The systems

| | Security updates | Packages |
|---|---|---|
| Ubuntu 24.04, Debian 13, Debian 12 | by themselves | apt |
| Fedora 44, AlmaLinux 9 | by themselves | dnf |
| Arch, openSUSE Tumbleweed | by hand, said at login | pacman, zypper |
| Kali, the small base without attack tools | by hand, said at login | apt |

[`deploy/build-images.sh`](deploy/build-images.sh) makes our own image of each from the public one of linuxcontainers.org. It refuses an image that still holds a user, SSH host keys or a machine id. The setting `IMAGES` says which are offered, and only those whose image is really there appear in the list.

Not here: Red Hat Enterprise Linux 10 and its relatives need a processor with AVX2, FreeBSD needs a full virtual machine, and for Gentoo there is no public image.

### The calls

All need a bearer token (audience `urn:crisper:rental`, scope `rental:backend`) from the OpenID Connect provider in the settings. `/healthz`, `/readyz` and `/metrics` need none, so keep the port internal.

| Call | What it does |
|---|---|
| `GET /v1/images` | The systems to choose from: `{"items": [{"id", "name", "note"}]}` |
| `PUT /v1/rentals/{id}` | Create or change it, body `{"owner_sub", "plan", "spec": {"image", "ssh_public_key"}}`. With `"restore_from": "<export>"` a new machine starts with the files of an older copy |
| `GET /v1/rentals/{id}` | `{"state", "endpoints", "message", "reason", "idle_since", "sleeps_at"}`, state `pending`, `running`, `suspended`, `failed` or `deleted`. The endpoint holds the finished `ssh` command |
| `POST /v1/rentals/{id}/suspend`, `/start` (or `/resume`), `/restart` | Stop and keep the disk, start again, restart |
| `POST /v1/rentals/{id}/export`, `GET .../exports/{export}` | A copy of the home folder, the list of packages and changed settings, at most 2 GB, kept 7 days |
| `DELETE /v1/rentals/{id}` | Delete the machine with its disk; with `?permanent=true` older copies too |
| `PUT /v1/rentals/{id}/ssh-key` | Another SSH key, body `{"ssh_public_key"}` |
| `GET /v1/rentals/{id}/usage` | Processor and memory in percent of the plan, and the running time of this week |
| `GET /v1/capacity` | `{"state", "used", "total"}`, state `normal`, `busy` or `full` |
| `GET /v1/capabilities` | Says that public pages are locked |
| `GET /v1/usage?since=...` | What each rental used, for the bill |
| `GET /v1/usage/week` | Running seconds of every rental since Monday |

When a state changes, the event `rental.state_changed` goes to RabbitMQ ([format](test/schemas)). It waits in the database while the broker is away. The service needs no right to create anything on the broker.

## Tests

```sh
dev/test-pg.sh && npm test    # against a real PostgreSQL and a pretended Incus
npm run test:broker           # against a real RabbitMQ, with only the rights the service needs
dev/test-machine.sh test      # in the VM: real machines that try to break out, reach each other and use up the server
dev/test-machine.sh systems   # in the VM: one machine of each operating system, from the first login to the delete
```

## What is not done

- It has not run for real users yet.
- Machines are containers. Full virtual machines are in the code but switched off and not ready.
- Students' machines are not backed up, and they are told so at every login.
- Exports of a machine need object storage and are off by default.
- One server only; machines do not move between servers.
- The portal and the sign-in are separate projects and not in this repository.

How to install and run it: [`RUNBOOK.txt`](RUNBOOK.txt). How to report a security problem: [`SECURITY.md`](SECURITY.md).

## Who made it

A project by [garg-ashmit](https://github.com/garg-ashmit) for the student club CRISPR. Many students have no Linux machine to learn on or to leave something running overnight, and the club has one server. This part lets them share it without getting in each other's way.

## Licence

[MIT](LICENSE). The names and the logo of the club are not part of it, see [NOTICE](NOTICE).
