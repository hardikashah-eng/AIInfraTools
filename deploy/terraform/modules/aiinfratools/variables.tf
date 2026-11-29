variable "platform" {
  description = "generic, gke, eks or aks (load-balancer annotations; on eks an Auto Mode gp3 StorageClass)."
  type        = string
  default     = "generic"
  validation {
    condition     = contains(["generic", "gke", "eks", "aks"], var.platform)
    error_message = "platform: generic, gke, eks or aks."
  }
}

variable "site" {
  description = "This cluster's site name, on the records its collector sends (letters, digits, . _ -)."
  type        = string
  default     = ""
}

variable "namespace" {
  description = "Namespace for the release."
  type        = string
  default     = "aiinfratools"
}

variable "image_tag" {
  description = "Tag of the ghcr.io/hardikashah-eng/aiinfratools-* images: main, sha-…, or a release such as 0.3.1."
  type        = string
  default     = "main"
}

variable "expose" {
  description = "private (port-forward only), internal (a load balancer on the private network) or public."
  type        = string
  default     = "private"
  validation {
    condition     = contains(["private", "internal", "public"], var.expose)
    error_message = "expose: private, internal or public."
  }
}

variable "store_size" {
  description = "The fleetops store's volume (about 1.1 GB a day at 10,000 GPUs every 10 s, raw)."
  type        = string
  default     = "50Gi"
}

variable "keep_data" {
  description = "Keep the store's volume when the release is destroyed. False, so a destroyed cluster leaves no disk billing."
  type        = bool
  default     = false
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
  description = "More Helm values, as YAML strings (deploy/helm/aiinfratools/values.yaml lists them)."
  type        = list(string)
  default     = []
}
