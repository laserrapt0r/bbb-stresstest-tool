output "kube_config" {
  # Uses a client certificate, so it stays valid during long tests.
  value     = azurerm_kubernetes_cluster.test.kube_config_raw
  sensitive = true
}

output "outbound_ip_ids" {
  value = azurerm_kubernetes_cluster.test.network_profile[0].nat_gateway_profile[0].effective_outbound_ips
}
