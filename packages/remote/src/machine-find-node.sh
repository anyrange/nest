# Run on the machine by `ssh <host> sh -s`: finds a Node there new enough to run the server, or puts one
# in the server's directory, then runs `machine-up.js` on it, which follows as a here-document. POSIX sh
# alone, whatever the person's own shell is. `NEST_*` are set by the lines put before this one.
set -eu
umask 077
say() { printf '@nest {"%s":"%s"}\n' "$1" "$2"; }
stop() { say "$1" "$2"; exit 0; }
[ -n "${HOME:-}" ] || stop failed "There is no home directory for this user there."
base="$HOME/.nest/servers/$NEST_NAME"
mkdir -p "$base" || stop failed "It could not make $base there."
chmod 700 "$base"

# What the person has in a terminal there: node, and the agents' programs, are often on that PATH alone.
shell="${SHELL:-/bin/sh}"
login=$("$shell" -lic 'echo "@path:$PATH:path@"' </dev/null 2>/dev/null | sed -n 's/.*@path:\(.*\):path@.*/\1/p' | tail -n 1) || login=""
[ -z "$login" ] || PATH="$login:$PATH"
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin"
export PATH

fits() {
  [ -x "$1" ] && "$1" -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1)' >/dev/null 2>&1
}
node=$(command -v node 2>/dev/null || true)
own="$base/node-$NEST_NODE"
if [ -z "$node" ] || ! fits "$node"; then
  node="$own/bin/node"
  if ! fits "$node"; then
    say progress "Downloading Node $NEST_NODE"
    case "$(uname -s)" in
      Linux) os=linux ;;
      Darwin) os=darwin ;;
      *) stop failed "It runs $(uname -s): install Node 22.18 or newer there." ;;
    esac
    case "$(uname -m)" in
      x86_64 | amd64) arch=x64 ;;
      aarch64 | arm64) arch=arm64 ;;
      *) stop failed "It is a $(uname -m): install Node 22.18 or newer there." ;;
    esac
    # Node's own builds are for glibc.
    if [ "$os" = linux ] && [ -n "$(ls /lib/ld-musl-* 2>/dev/null || true)" ]; then
      stop failed "Its Linux has no glibc, which Node's builds need: install Node 22.18 or newer there."
    fi
    file="node-$NEST_NODE-$os-$arch.tar.gz"
    from="$NEST_NODE_FROM/$NEST_NODE"
    work=$(mktemp -d "$base/node.XXXXXX")
    trap 'rm -rf "${work:?}"' EXIT
    if command -v curl >/dev/null 2>&1; then
      get() { curl -fsSL --retry 2 -o "$2" "$1"; }
    elif command -v wget >/dev/null 2>&1; then
      get() { wget -q -O "$2" "$1"; }
    else
      stop failed "It has no Node, and no curl or wget to download one with."
    fi
    get "$from/$file" "$work/$file" && get "$from/SHASUMS256.txt" "$work/sums" ||
      stop failed "It has no Node 22.18 or newer, and could not download one."
    wanted=$(sed -n "s/^\([0-9a-f]\{64\}\)  $file\$/\1/p" "$work/sums")
    if command -v sha256sum >/dev/null 2>&1; then
      had=$(sha256sum "$work/$file" | cut -d ' ' -f 1)
    else
      had=$(shasum -a 256 "$work/$file" | cut -d ' ' -f 1)
    fi
    [ -n "$wanted" ] && [ "$wanted" = "$had" ] || stop failed "The Node it downloaded is not the one it should be."
    mkdir "$work/node"
    tar -xzf "$work/$file" -C "$work/node" --strip-components=1
    # One that is there and does not run.
    [ ! -e "$own" ] || mv "$own" "$work/old"
    mv "$work/node" "$own"
    rm -rf "${work:?}"
    trap - EXIT
    fits "$node" || stop failed "The Node it downloaded does not run there."
  fi
fi
PATH="$(dirname "$node"):$PATH"
export PATH
# Put there whole: another that sets up at this moment may be about to run it.
up=$(mktemp "$base/up.XXXXXX")
cat >"$up" <<'@NEST_UP_ENDS'
