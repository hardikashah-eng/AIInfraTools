output "kubeconfig_command" {
  description = "Point kubectl at the cluster."
  value       = "az aks get-credentials -g ${azurerm_resource_group.this.name} -n ${azurerm_kubernetes_cluster.this.name}"
}

output "next_steps" {
  description = "How to reach what was installed."
  value       = module.aiinfratools.next_steps
}
