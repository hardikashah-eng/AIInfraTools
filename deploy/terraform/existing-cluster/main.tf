# AIInfraTools on a cluster you already have: a neocloud's managed Kubernetes (CoreWeave, Nebius, Lambda, Crusoe, …),
# on-prem, k3s, or a GKE/EKS/AKS cluster made elsewhere. Hub, or a site that sends its GPU metrics to a hub.
#   cd deploy/terraform/existing-cluster && terraform init && terraform apply -var context=MY_CONTEXT
#   … -var site=onprem-sd -var hub_url=https://fleetops.example.com -var hub_token=fo_…   (a site)

terraform {
  required_version = ">= 1.5"
  required_providers {
    helm = {
      source  = "hashicorp/helm"
      version = "~> 2.17"
    }
  }
}

provider "helm" {
  kubernetes {
    config_path    = pathexpand(var.kubeconfig)
    config_context = var.context
  }
}

module "aiinfratools" {
  source       = "../modules/aiinfratools"
  platform     = var.platform
  site         = var.site
  namespace    = var.namespace
  expose       = var.expose
  image_tag    = var.image_tag
  store_size   = var.store_size
  hub_url      = var.hub_url
  hub_token    = var.hub_token
  extra_values = var.extra_values
}
