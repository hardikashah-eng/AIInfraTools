# AIInfraTools on AWS: a VPC, an EKS Auto Mode cluster (nodes come and go with the pods) and the chart.
#   cd deploy/terraform/aws && terraform init && terraform apply

terraform {
  required_version = ">= 1.5"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.95"
    }
    helm = {
      source  = "hashicorp/helm"
      version = "~> 2.17"
    }
  }
}

provider "aws" {
  region = var.region
}

data "aws_availability_zones" "available" {
  state = "available"
}

locals {
  azs = slice(data.aws_availability_zones.available.names, 0, 3)
}

module "vpc" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "~> 5.19"

  name               = var.cluster_name
  cidr               = "10.42.0.0/16"
  azs                = local.azs
  private_subnets    = [for i, az in local.azs : cidrsubnet("10.42.0.0/16", 4, i)]
  public_subnets     = [for i, az in local.azs : cidrsubnet("10.42.0.0/16", 8, 48 + i)]
  enable_nat_gateway = true
  single_nat_gateway = true

  public_subnet_tags  = { "kubernetes.io/role/elb" = 1 }
  private_subnet_tags = { "kubernetes.io/role/internal-elb" = 1 }
}

module "eks" {
  source  = "terraform-aws-modules/eks/aws"
  version = "~> 20.31"

  cluster_name                             = var.cluster_name
  cluster_version                          = var.kubernetes_version
  cluster_endpoint_public_access           = true
  enable_cluster_creator_admin_permissions = true
  vpc_id                                   = module.vpc.vpc_id
  subnet_ids                               = module.vpc.private_subnets

  cluster_compute_config = {
    enabled    = true
    node_pools = ["general-purpose"]
  }
}

provider "helm" {
  kubernetes {
    host                   = module.eks.cluster_endpoint
    cluster_ca_certificate = base64decode(module.eks.cluster_certificate_authority_data)
    exec {
      api_version = "client.authentication.k8s.io/v1beta1"
      command     = "aws"
      args        = ["eks", "get-token", "--cluster-name", module.eks.cluster_name, "--region", var.region]
    }
  }
}

module "aiinfratools" {
  source     = "../modules/aiinfratools"
  platform   = "eks"
  site       = coalesce(var.site, "aws-${var.region}")
  expose     = var.expose
  image_tag  = var.image_tag
  hub_url    = var.hub_url
  hub_token  = var.hub_token
  depends_on = [module.eks]
}
