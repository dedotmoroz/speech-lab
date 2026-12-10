#!/usr/bin/env bash
set -Eeuo pipefail

repo=/opt/speech-lab
runtime_dir=/etc/speech-lab
compose_env="$runtime_dir/compose.env"
registry=ghcr.io
image_repo=ghcr.io/dedotmoroz/speech-lab-backend
command_line=${SSH_ORIGINAL_COMMAND:-${*:-}}

read -r action commit actor extra <<<"$command_line"
if [[ "$action" != deploy || ! "$commit" =~ ^[0-9a-f]{40}$ || ! "$actor" =~ ^[A-Za-z0-9_-]+$ || -n "${extra:-}" ]]; then
  echo "Недопустимая команда деплоя" >&2
  exit 64
fi

if [[ ! -d "$repo/.git" || ! -f "$runtime_dir/speech-lab.env" ]]; then
  echo "Сервер не подготовлен для Speech Lab" >&2
  exit 69
fi

IFS= read -r ghcr_token
if [[ -z "$ghcr_token" ]]; then
  echo "Не передан временный токен GHCR" >&2
  exit 65
fi

previous_commit=$(git -C "$repo" rev-parse HEAD)
previous_image=$(docker inspect --format '{{.Config.Image}}' speech-lab-api 2>/dev/null || true)
candidate_env=$(mktemp "$runtime_dir/compose.env.candidate.XXXXXX")
rollback_env=$(mktemp "$runtime_dir/compose.env.rollback.XXXXXX")
docker_config=$(mktemp -d "$runtime_dir/docker-config.XXXXXX")
export DOCKER_CONFIG="$docker_config"
deployed=0
nginx_changed=0

cleanup() {
  status=$?
  set +e

  if [[ $status -ne 0 && $deployed -eq 1 && -n "$previous_image" ]]; then
    echo "Деплой не прошёл healthcheck, возвращаю предыдущий образ" >&2
    git -C "$repo" reset --hard "$previous_commit" >/dev/null
    printf 'SPEECH_LAB_IMAGE=%s\n' "$previous_image" >"$rollback_env"
    chmod 600 "$rollback_env"
    docker compose --project-directory "$repo" --env-file "$rollback_env" \
      up -d --no-build --wait --wait-timeout 120 >/dev/null
    if [[ $nginx_changed -eq 1 ]]; then
      docker compose --project-directory "$repo" --env-file "$rollback_env" \
        up -d --no-build --no-deps --force-recreate speech-edge >/dev/null
    fi
    mv "$rollback_env" "$compose_env"
  fi

  docker logout "$registry" >/dev/null 2>&1 || true
  rm -f "$candidate_env" "$rollback_env"
  rm -rf "$docker_config"
  unset ghcr_token
  exit "$status"
}
trap cleanup EXIT

printf '%s' "$ghcr_token" | docker login "$registry" --username "$actor" --password-stdin >/dev/null
unset ghcr_token

git -C "$repo" fetch --quiet origin main
git -C "$repo" merge-base --is-ancestor "$commit" origin/main
if ! git -C "$repo" diff --quiet "$previous_commit" "$commit" -- compose.yaml deploy/nginx.conf; then
  nginx_changed=1
fi
git -C "$repo" reset --hard "$commit" >/dev/null
deployed=1

image="$image_repo:$commit"
printf 'SPEECH_LAB_IMAGE=%s\n' "$image" >"$candidate_env"
chmod 600 "$candidate_env"

docker compose --project-directory "$repo" --env-file "$candidate_env" config --quiet
docker compose --project-directory "$repo" --env-file "$candidate_env" pull speech-api
docker compose --project-directory "$repo" --env-file "$candidate_env" \
  up -d --no-build --wait --wait-timeout 120

if [[ $nginx_changed -eq 1 ]]; then
  docker compose --project-directory "$repo" --env-file "$candidate_env" \
    up -d --no-build --no-deps --force-recreate speech-edge
  docker compose --project-directory "$repo" --env-file "$candidate_env" \
    exec -T speech-edge nginx -t
fi

status_json=$(curl --fail --silent --show-error \
  --resolve gate.godearth.org:8444:127.0.0.1 \
  -H 'Origin: https://dedotmoroz.github.io' \
  https://gate.godearth.org:8444/api/status)
grep -q '"mode":"model"' <<<"$status_json"

mv "$candidate_env" "$compose_env"
deployed=0
echo "Speech Lab backend развёрнут: $commit"
