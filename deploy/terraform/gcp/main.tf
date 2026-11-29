# AIInfraTools on Google Cloud: a GKE Autopilot cluster (you pay for the pods) and the chart.
#   cd deploy/terraform/gcp && terraform init && terraform apply -var project=MY_PROJECT

terraform {
  required_version = ">= 1.5"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 6.0"
    }
    helm = {
      source  = "hashicorp/helm"
      version = "~> 2.17"
    }
  }
}

provider "google" {
  project = var.project
  region  = var.region
}

resource "google_project_service" "container" {
  service            = "container.googleapis.com"
  disable_on_destroy = false
}

resource "google_container_cluster" "this" {
  name                = var.cluster_name
  location            = var.region
  enable_autopilot    = true
  deletion_protection = false
  depends_on          = [google_project_service.container]
}

data "google_client_config" "this" {}

provider "helm" {
  kubernetes {
    host                   = "https://${google_container_cluster.this.endpoint}"
    token                  = data.google_client_config.this.access_token
    cluster_ca_certificate = base64decode(google_container_cluster.this.master_auth[0].cluster_ca_certificate)
  }
}

module "aiinfratools" {
  source     = "../modules/aiinfratools"
  platform   = "gke"
  site       = coalesce(var.site, "gcp-${var.region}")
  expose     = var.expose
  image_tag  = var.image_tag
  hub_url    = var.hub_url
  hub_token  = var.hub_token
  depends_on = [google_container_cluster.this]
}
