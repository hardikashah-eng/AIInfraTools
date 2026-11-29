output "kubeconfig_command" {
  description = "Point kubectl at the cluster."
  value       = "aws eks update-kubeconfig --name ${module.eks.cluster_name} --region ${var.region}"
}

output "next_steps" {
  description = "How to reach what was installed."
  value       = module.aiinfratools.next_steps
}
