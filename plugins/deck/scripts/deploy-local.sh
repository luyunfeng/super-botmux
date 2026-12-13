#!/usr/bin/env bash
# Build outside the linked checkout. Only --apply changes the installed Deck service.
set -euo pipefail
umask 077
root=$(cd "$(dirname "$0")/../../.." && pwd -P)
cd "$root"
dry=0 apply=0 dirty=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry=1 ;;
    --allow-dirty) dirty=1 ;;
    --apply) apply=1 ;;
    *) echo "用法: $0 [--allow-dirty] [--dry-run | --apply]" >&2; exit 2 ;;
  esac
done
if (( dry && apply )); then echo '--dry-run 与 --apply 互斥' >&2; exit 2; fi
if [[ -n "$(git status --porcelain)" && "$dirty" == 0 ]]; then
  echo '存在未提交文件。检查后可用 --allow-dirty 包含这些改动。' >&2; exit 1
fi
home="$HOME/.botmux"
bin="$home/bin/botmux"
[[ -x "$bin" && -f "$home/bots.json" ]] || { echo '缺少 botmux 或 bots.json' >&2; exit 1; }
verify_apps() {
  "$bin" observe --active | node --input-type=module -e '
    import {readFileSync} from "node:fs";
    const raw=JSON.parse(readFileSync(process.argv[1],"utf8"));
    const configured=(raw.bots ?? raw).filter(b=>b.enabled!==false && !b.disabled).map(b=>b.larkAppId);
    const online=JSON.parse(readFileSync(0,"utf8")).daemons;
    const actual=online.map(d=>d.larkAppId);
    if (!configured.length || configured.some(id=>!id) || new Set(configured).size!==configured.length ||
        online.some(d=>d.probe?.status!=="ok") || JSON.stringify(configured.sort())!==JSON.stringify(actual.sort()))
      {
        console.error("AppID 校验失败，配置 " + configured.length + " 个，在线 " + actual.length + " 个，匹配 " +
          configured.filter(id=>actual.includes(id)).length + " 个，探测失败 " + online.filter(d=>d.probe?.status!=="ok").length + " 个。");
        process.exit(1);
      }
    console.log("已核对 "+configured.length+" 个运行态 AppID");
  ' "$home/bots.json"
}
dest="$home/releases/deck"
echo "隔离构建 $(git rev-parse --short HEAD) → $dest"
echo 'bun run build && node plugins/deck/scripts/build.mjs'
echo '应用时仅停止 Deck、安装非链接副本，再启动 Deck。'
verify_apps
if (( dry )); then exit 0; fi
mkdir -p "$dest"
stage=$(mktemp -d "$dest/.build.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
git ls-files -co --exclude-standard -z | rsync -a --from0 --files-from=- ./ "$stage/"
ln -s "$root/node_modules" "$stage/node_modules"
(cd "$stage" && bun run build && node plugins/deck/scripts/build.mjs)
release=$(mktemp -d "$dest/$(git rev-parse --short HEAD).XXXXXXXX")
mkdir -p "$release/plugins/deck"
cp -R "$stage/dist" "$stage/package.json" "$release/"
cp -R "$stage/plugins/deck/dist" "$stage/plugins/deck/package.json" "$release/plugins/deck/"
verify_apps
echo "已生成 $release"
if (( !apply )); then echo "未切换服务。使用 --apply 显式发布。"; exit 0; fi
# The installer requires a stopped service. Preserve the last runtime for rollback.
mkdir -p "$stage/previous"
cp -Lr "$home/plugins/deck/dist" "$stage/previous/dist"
cp "$release/plugins/deck/package.json" "$stage/previous/"
"$bin" plugin service stop deck
if ! "$bin" plugin install "$release/plugins/deck" || ! "$bin" plugin service start deck; then
  echo '发布失败，尝试恢复上次的 Deck 运行文件' >&2
  "$bin" plugin service stop deck || true
  "$bin" plugin install "$stage/previous"
  "$bin" plugin service start deck
  exit 1
fi
