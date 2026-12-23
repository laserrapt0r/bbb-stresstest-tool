# Load test in Azure at the push of a button

[Deutsch](azure.de.md) · **English**

A GitHub workflow creates a cluster in Azure, runs a scenario, keeps the report and deletes everything again.

> **Status:** Terraform, workflows and scripts were checked statically, the test control with simulated bots. A run in Azure is still
> pending. So start with `small-check.yaml`.

## Sequence

1. **Build the images** and store them in the GitHub Container Registry, once per commit.
2. **Plan:** Check the access to BBB and the scenario, calculate the number of nodes and compare it with the vCPU quota. Up to here, Azure costs nothing.
3. **Create:** Terraform creates a resource group with an AKS cluster.
4. **Test:** Self-test with 2 bots, then the scenario. The controller gets no public address.
5. **Keep the report** as an artifact of the workflow (HTML, CSV, JSON) for 90 days.
6. **Delete** the whole resource group, also after an error, an abort or a timeout.

## One-time setup

Preferably use a separate Azure subscription: The pipeline may create and delete resources in it (*Contributor*).

1. Copy the repo to your own GitHub account if it belongs to somebody else, and enable *Actions* there. In a
   fork, also enable the workflow *Azure cleanup* itself, otherwise no test starts.
2. In the Azure Cloud Shell, select the right subscription, upload [bootstrap.sh](../deploy/azure/bootstrap.sh) and run it. You need the rights to
   create app registrations and role assignments.

   ```sh
   az account set --subscription NAME
   gh auth login
   bash bootstrap.sh OWNER/REPO
   ```

   The script asks for the address and the secret of the BBB server and enters all values in GitHub.
3. Only without `gh auth login`: Enter the printed values yourself: `AZURE_CLIENT_ID`, `AZURE_TENANT_ID` and `AZURE_SUBSCRIPTION_ID` as *variables*, `BBB_API_URL`
   and `BBB_SECRET` as *secrets*. The optional variable `BBB_CHECKSUM` selects another method than `sha256`.
4. Request a higher vCPU quota for the region, see below.
5. Create a budget with an alert in Azure. It stops nothing, but reports unexpected costs.

Everybody with write access to the repo can start tests at the expense of this subscription.

No Azure password is stored. The sign-in only works for workflows on the branch `main` of this repo.

## Start a test

*Actions → Azure load test → Run workflow*, or on the command line:

```sh
gh workflow run azure-load-test.yml -f scenario=small-check.yaml
```

| Input | Meaning |
|---|---|
| `scenario` | File from [scenarios/](../scenarios/). Put your own scenarios there, their `target` gets replaced |
| `vm_size` | VM size of the bot nodes, `auto` picks the most economical one |
| `location` | Azure region, default `germanywestcentral` |
| `max_minutes` | The test ends after this time, at most 300 |
| `self_test` | Check with 2 bots first |
| `language` | Language of the report |

| Scenario | Bots | Nodes | Quota (vCPU) | Test time | Costs approx. |
|---|---|---|---|---|---|
| `classes-20x25-cameras.yaml` | 500 | 27 × 32 vCPU | 868 | 17 min | 46 € |
| `conference-100-cameras-screen.yaml` | 100 | 6 × 32 vCPU | 196 | 25 min | 12 € |
| `conference-100-cameras.yaml` | 100 | 6 × 32 vCPU | 196 | 25 min | 12 € |
| `conference-200-cameras-screen.yaml` | 200 | 14 × 32 vCPU | 452 | 26 min | 27 € |
| `conference-200-cameras.yaml` | 200 | 12 × 32 vCPU | 388 | 26 min | 24 € |
| `endurance-50-users-2h.yaml` | 50 | 2 × 32 vCPU | 68 | 123 min | 11 € |
| `join-storm-200.yaml` | 200 | 11 × 32 vCPU | 356 | 5 min | 15 € |
| `lecture-0500-listeners.yaml` | 501 | 18 × 32 vCPU | 580 | 27 min | 37 € |
| `lecture-0750-listeners.yaml` | 751 | 26 × 32 vCPU | 836 | 20 min | 48 € |
| `lecture-1000-listeners.yaml` | 1001 | 35 × 32 vCPU | 1124 | 27 min | 73 € |
| `lecture-1250-listeners.yaml` | 1251 | 44 × 32 vCPU | 1412 | 33 min | 100 € |
| `lecture-1500-listeners.yaml` | 1501 | 52 × 32 vCPU | 1668 | 40 min | 130 € |
| `lecture-1750-listeners.yaml` | 1751 | 61 × 32 vCPU | 1956 | 47 min | 167 € |
| `lecture-2000-listeners.yaml` | 2001 | 69 × 32 vCPU | 2212 | 53 min | 202 € |
| `meetings-seminars-20.yaml` | 500 | 27 × 32 vCPU | 868 | 27 min | 54 € |
| `meetings-teams-10.yaml` | 300 | 15 × 32 vCPU | 484 | 30 min | 32 € |
| `multiple-meetings-fixed.yaml` | 300 | 9 × 32 vCPU | 292 | 24 min | 18 € |
| `panel-5-cameras-500-listeners.yaml` | 505 | 13 × 32 vCPU | 420 | 27 min | 28 € |
| `screenshare-all-cameras.yaml` | 50 | 4 × 32 vCPU | 132 | 47 min | 11 € |
| `screenshare-one-camera.yaml` | 100 | 4 × 32 vCPU | 132 | 47 min | 11 € |
| `small-check.yaml` | 5 | 1 × 8 vCPU | 12 | 3 min | 0.70 € |

**Costs:** Estimate without tax, with list prices for `germanywestcentral` of December 2026. It includes 45 minutes for creation, bot start,
self-test and deletion, and 1.5 Mbit/s received per bot, both assumptions. A test that ends early at a limit gets cheaper. Before each
run, the workflow prints the estimate with current prices. `node deploy/azure/nodes.mjs` creates this table again, after `npm ci` and
`npm run build`.

**Large lectures:** At 1.5 Mbit/s per listener, the BBB server has to send about 3 Gbit/s for 2000 listeners. A connection with 1 Gbit/s would
be full at about 650 listeners. The test then measures the line.

**Large conferences:** The moderator receives all cameras. The size of this bot is extrapolated, at most 10 received cameras were measured.
If the step becomes invalid because of the bot load, enter more `cpu` in the role `host`.

**Result:** The workflow is green if the test gave a result, also if it found a limit. Red means no valid result, or an error while
creating or deleting.

## Edit scenarios

Each scenario is a short text file in [scenarios/](../scenarios/). Open and edit or copy the file on GitHub, save the change on `main` and
enter the file name when starting. The workflow recalculates nodes and costs. The [README](../README.md#scenarios) explains all fields. In
your own cluster, you can also change them in the UI. More than 2500 bots need a higher `config.maxBotsPerRun` there.

## Points to note

- **Permission:** The operator of the BBB server has to agree to the load test.
- **Network:** The BBB server must be reachable from the internet. All bots come from **one** IP address, which the workflow prints before
  the test and which changes with every run. Rate limits and firewalls may react to it.
- **Quota:** New subscriptions usually have too few vCPU. Both values count: the VM family (*FSv2* or *DASv5*) and the total of the
  region.
- **Costs:** They arise from creation to deletion, mainly for the bot nodes. In private repos, the workflow also uses GitHub Actions minutes.
- **Aborting:** If you cancel the workflow, it deletes the cluster and tries to save the measurements so far before.
- **Safety net:** *Azure cleanup* runs after every test and every 6 hours in addition. It deletes test groups whose workflow has ended or
  whose time is over. If the delete
  step is red, check the Azure portal: All groups are named `bbb-stress-…`, each with a group `MC_bbb-stress-…` created by
  Azure.
- **Keeping the report:** GitHub deletes the artifact after 90 days. Download important reports before.

## If the sign-in fails

If `azure/login` reports that no matching *federated identity* exists, the message contains the expected `subject`. It must match the
entry of the app registration `bbb-stress-github` exactly, otherwise change it there. For repositories created or renamed after
15 July 2026 it also contains numbers (`repo:NAME@ID/REPO@ID:…`). `bootstrap.sh` only registers this form if you have signed in with
`gh auth login` before.
