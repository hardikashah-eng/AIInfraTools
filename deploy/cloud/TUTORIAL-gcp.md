# Deploy AIInfraTools on Google Cloud

## Choose a project

<walkthrough-project-setup></walkthrough-project-setup>

```sh
gcloud config set project <walkthrough-project-id/>
```

## Deploy

This makes a GKE Autopilot cluster named `aiinfratools` in `us-central1` (about 10 minutes; you pay for the pods,
roughly the price of one small VM) and installs fleetops, Grafana and the FleetScope and Inference Sizer pages.

```sh
deploy/cloud/up.sh gcp
```

Already have a GKE cluster? `deploy/cloud/up.sh gcp --cluster NAME --region REGION --use-existing`.

## Open it

The commands are printed at the end of the install. Grafana:

```sh
kubectl -n aiinfratools port-forward svc/grafana 8080:3000
```

Then use Cloud Shell's **Web preview** on port 8080. The admin password:

```sh
kubectl -n aiinfratools get secret grafana-admin -o jsonpath='{.data.password}' | base64 -d; echo
```

## Remove it

```sh
deploy/cloud/down.sh gcp
```

This deletes the store's disk and the cluster `up.sh` made. Other options: `deploy/cloud/down.sh --help`.
