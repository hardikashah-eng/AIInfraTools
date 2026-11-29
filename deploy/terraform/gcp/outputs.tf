output "kubeconfig_command" {
  description = "Point kubectl at the cluster."
  value       = "gcloud container clusters get-credentials ${google_container_cluster.this.name} --region ${var.region} --project ${var.project}"
}

output "next_steps" {
  description = "How to reach what was installed."
  value       = module.aiinfratools.next_steps
}
