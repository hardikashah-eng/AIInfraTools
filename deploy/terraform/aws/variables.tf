variable "region" {
  description = "AWS region."
  type        = string
  default     = "us-east-1"
}

variable "cluster_name" {
  description = "EKS cluster name (also the VPC's)."
  type        = string
  default     = "aiinfratools"
}

variable "kubernetes_version" {
  description = "EKS Kubernetes version. Null: EKS's default."
  type        = string
  default     = null
}

variable "site" {
  description = "Site name on this cluster's records. Empty: aws-<region>."
  type        = string
  default     = ""
}

variable "expose" {
  description = "private, internal or public."
  type        = string
  default     = "private"
}

variable "image_tag" {
  description = "Image tag. Empty: the chart's release; or main, sha-…."
  type        = string
  default     = ""
}

variable "hub_url" {
  description = "Site mode: the hub's fleetops URL. Empty: this cluster is the hub."
  type        = string
  default     = ""
}

variable "hub_token" {
  description = "Site mode: the hub's collector token."
  type        = string
  default     = ""
  sensitive   = true
}
