output "namespace" {
  description = "Namespace of the release."
  value       = helm_release.aiinfratools.namespace
}

output "next_steps" {
  description = "How to reach what was installed."
  value       = <<-EOT
    Tokens:   kubectl -n ${var.namespace} get secret fleetops-tokens -o jsonpath='{.data.admin}' | base64 -d
    Grafana:  kubectl -n ${var.namespace} port-forward svc/grafana 3000:3000   (password: secret grafana-admin)
    Pages:    kubectl -n ${var.namespace} port-forward svc/web 8080:80
    fleetops: kubectl -n ${var.namespace} port-forward svc/fleetops 9400:9400
  EOT
}
