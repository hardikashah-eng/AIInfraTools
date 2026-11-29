variable "kubeconfig" {
  description = "Path to the kubeconfig."
  type        = string
  default     = "~/.kube/config"
}

variable "context" {
  description = "kubeconfig context of the cluster. Null: the current context."
  type        = string
  default     = null
}

variable "platform" {
  description = "generic (neocloud, on-prem), gke, eks or aks."
  type        = string
  default     = "generic"
}

variable "site" {
  description = "Site name on this cluster's records, e.g. onprem-sd or coreweave-us-east."
  type        = string
  default     = ""
}

variable "namespace" {
  description = "Namespace for the release."
  type        = string
  default     = "aiinfratools"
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

variable "store_size" {
  description = "The fleetops store's volume."
  type        = string
  default     = "50Gi"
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

variable "extra_values" {
  description = "More Helm values as YAML strings, e.g. a storage class: [\"fleetops: {persistence: {storageClass: fast}}\"]."
  type        = list(string)
  default     = []
}
