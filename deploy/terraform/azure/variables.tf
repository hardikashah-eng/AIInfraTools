variable "subscription_id" {
  description = "Azure subscription ID (az account show --query id -o tsv). Null: ARM_SUBSCRIPTION_ID."
  type        = string
  default     = null
}

variable "location" {
  description = "Azure region."
  type        = string
  default     = "eastus"
}

variable "resource_group" {
  description = "Resource group to create for the cluster."
  type        = string
  default     = "aiinfratools-rg"
}

variable "cluster_name" {
  description = "AKS cluster name."
  type        = string
  default     = "aiinfratools"
}

variable "node_count" {
  description = "Nodes in the system pool."
  type        = number
  default     = 1
}

variable "node_size" {
  description = "VM size for the nodes."
  type        = string
  default     = "Standard_D4s_v5"
}

variable "site" {
  description = "Site name on this cluster's records. Empty: azure-<location>."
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
