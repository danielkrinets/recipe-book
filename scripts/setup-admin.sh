#!/bin/bash
# Tells the server who runs Kirti. Run it before the deployment.
# Lost the admin password and the recovery codes? Run it again and redeploy: the panel asks for a new password.
# A Telegram ID is not a secret; you learn yours from @userinfobot in Telegram.
set -e

printf 'Ваш Telegram ID (только цифры): '
read -r ID
ID=$(printf '%s' "$ID" | tr -d '[:space:]')
digits='^[0-9]{5,15}$'
[[ "$ID" =~ $digits ]] || { echo 'Это не похоже на ID: нужны только цифры.'; exit 1; }

PROJECT=(--project recipe-book-tma --scope daniel4543s-projects --force)
printf %s "$ID" | vercel env add ADMIN_ID production "${PROJECT[@]}" >/dev/null
openssl rand -hex 16 | tr -d '\n' | vercel env add ADMIN_RESET production "${PROJECT[@]}" >/dev/null

echo "Готово. После публикации откройте Kirti у себя в Telegram: профиль → «Панель админа» → придумайте пароль."
