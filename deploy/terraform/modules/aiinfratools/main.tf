# The AIInfraTools Helm chart (deploy/helm/aiinfratools) on whatever cluster the calling module's helm provider points
# at. Hub mode by default; set hub_url and hub_token for a site that only sends its GPU metrics to a hub.

terraform {
  required_version = ">= 1.5"
  required_providers {
    helm = {
      source  = "hashicorp/helm"
      version = "~> 2.17"
    }
  }
}

locals {
  site_mode = var.hub_url != ""
  values = {
    platform = var.platform
    site     = var.site
    image    = { tag = var.image_tag }
    expose = {
      type     = var.expose == "private" ? "ClusterIP" : "LoadBalancer"
      internal = var.expose != "public"
    }
    fleetops  = { enabled = !local.site_mode, persistence = { size = var.store_size, keep = var.keep_data } }
    grafana   = { enabled = !local.site_mode }
    web       = { enabled = !local.site_mode }
    collector = { enabled = true, hub = { url = var.hub_url } }
  }
}

resource "helm_release" "aiinfratools" {
  name             = "aiinfratools"
  chart            = "${path.module}/../../../helm/aiinfratools"
  namespace        = var.namespace
  create_namespace = true
  wait             = true
  timeout          = 900
  values           = concat([yamlencode(local.values)], var.extra_values)

  # always set (empty in hub mode, where the chart ignores it): a sensitive value can't decide a dynamic block
  set_sensitive {
    name  = "collector.hub.token"
    value = var.hub_token
  }
}
