#!/bin/bash
# One-time setup in Azure, best run in the Azure Cloud Shell. Creates an identity that only this
# GitHub repository can use. There is no password. Can be run again.
# Sign in to GitHub first (gh auth login), then the script also sets the variables and secrets.
#   ./bootstrap.sh OWNER/REPO [BRANCH]
set -euo pipefail
REPO=${1:?OWNER/REPO}; DEFAULT_BRANCH=main; NAME=bbb-stress-github
# Azure compares the name with exact upper and lower case.
if command -v gh >/dev/null && gh auth status >/dev/null 2>&1; then
  REPO=$(gh repo view "$REPO" --json nameWithOwner -q .nameWithOwner)
  DEFAULT_BRANCH=$(gh repo view "$REPO" --json defaultBranchRef -q .defaultBranchRef.name)
  WITH_IDS=$(gh api "repos/$REPO" --jq '"\(.owner.login)@\(.owner.id)/\(.name)@\(.id)"')
else
  WITH_IDS=
  echo "Not signed in to GitHub: if the repository is newer than July 2026, sign in (gh auth login) and run this script again."
fi
BRANCH=${2:-$DEFAULT_BRANCH}
SUBSCRIPTION=$(az account show --query id -o tsv); TENANT=$(az account show --query tenantId -o tsv)
echo "Subscription: $(az account show --query name -o tsv) ($SUBSCRIPTION)"

for provider in Microsoft.ContainerService Microsoft.Compute Microsoft.Network Microsoft.Storage Microsoft.ManagedIdentity; do
  az provider register --namespace "$provider" --wait
done

# Only an app of the caller: others in the tenant could have used the same name.
APP=$(az ad app list --show-mine --query "[?displayName=='$NAME'].appId | [0]" -o tsv)
[ -n "$APP" ] || APP=$(az ad app create --display-name "$NAME" --query appId -o tsv)
az ad sp show --id "$APP" >/dev/null 2>&1 || az ad sp create --id "$APP" >/dev/null
OBJECT=$(az ad sp show --id "$APP" --query id -o tsv)

add_credential() { # NAME SUBJECT
  [ -z "$(az ad app federated-credential list --id "$APP" --query "[?subject=='$2'].id" -o tsv)" ] || return 0
  local parameters="{
    \"name\": \"$1\",
    \"issuer\": \"https://token.actions.githubusercontent.com\",
    \"subject\": \"$2\",
    \"audiences\": [\"api://AzureADTokenExchange\"]
  }" existing
  # A repository that was deleted and created again has the same name but a new id.
  existing=$(az ad app federated-credential list --id "$APP" --query "[?name=='$1'].id" -o tsv)
  if [ -n "$existing" ]; then
    az ad app federated-credential update --id "$APP" --federated-credential-id "$existing" --parameters "$parameters" >/dev/null
  else
    az ad app federated-credential create --id "$APP" --parameters "$parameters" >/dev/null
  fi
}
# The cleanup always runs on the default branch, whatever branch the test used.
for branch in $(printf '%s\n' "$DEFAULT_BRANCH" "$BRANCH" | sort -u); do
  CREDENTIAL="github-$(echo "$REPO-$branch" | tr -c 'a-zA-Z0-9\n' '-')"
  add_credential "$CREDENTIAL" "repo:$REPO:ref:refs/heads/$branch"
  # Repositories created or renamed after 15 July 2026 sign in with their ids as well. GitHub sends only one of both forms.
  [ -z "$WITH_IDS" ] || add_credential "$CREDENTIAL-ids" "repo:$WITH_IDS:ref:refs/heads/$branch"
done
# Contributor: the pipeline creates and deletes whole resource groups.
az role assignment create --assignee-object-id "$OBJECT" --assignee-principal-type ServicePrincipal \
  --role Contributor --scope "/subscriptions/$SUBSCRIPTION" >/dev/null

# With a signed-in GitHub CLI (gh auth login), the script enters everything itself.
if command -v gh >/dev/null && gh auth status >/dev/null 2>&1; then
  gh variable set AZURE_CLIENT_ID --repo "$REPO" --body "$APP"
  gh variable set AZURE_TENANT_ID --repo "$REPO" --body "$TENANT"
  gh variable set AZURE_SUBSCRIPTION_ID --repo "$REPO" --body "$SUBSCRIPTION"
  read -rp "BBB API URL (https://HOST/bigbluebutton/api, empty to skip): " URL
  if [ -n "$URL" ]; then
    read -rsp "BBB secret (bbb-conf --secret, not shown): " SECRET; echo
    printf %s "$URL" | gh secret set BBB_API_URL --repo "$REPO"
    printf %s "$SECRET" | gh secret set BBB_SECRET --repo "$REPO"
  fi
  echo "Done. Start a test under https://github.com/$REPO/actions"
  exit 0
fi

cat <<OUT

Set these repository variables in GitHub (Settings > Secrets and variables > Actions > Variables):
  AZURE_CLIENT_ID        $APP
  AZURE_TENANT_ID        $TENANT
  AZURE_SUBSCRIPTION_ID  $SUBSCRIPTION
and these repository secrets:
  BBB_API_URL            https://HOST/bigbluebutton/api
  BBB_SECRET             output of "bbb-conf --secret"
OUT
