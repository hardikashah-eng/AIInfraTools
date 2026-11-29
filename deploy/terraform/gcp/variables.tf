variable "project" {
  description = "Google Cloud project ID."
  type        = string
}

variable "region" {
  description = "Region for the Autopilot cluster."
  type        = string
  default     = "us-central1"
}

variable "cluster_name" {
  description = "GKE cluster name."
  type        = string
  default     = "aiinfratools"
}

variable "site" {
  description = "Site name on this cluster's records. Empty: gcp-<region>."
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
