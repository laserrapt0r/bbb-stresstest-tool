# Everything lives in one resource group, so deleting the group removes all of it.
# The state is therefore not kept: the workflow deletes the group and not single resources.

provider "azurerm" {
  # bootstrap.sh registers the providers once. The pipeline needs no rights for that.
  resource_provider_registrations = "none"
  features {}
}

locals {
  tags = {
    app = "bbb-stress-test"
    run = var.run_id
    # Unix time. The cleanup workflow deletes the group after it.
    expires = tostring(var.expires)
  }
}

resource "azurerm_resource_group" "test" {
  name     = "bbb-stress-${var.run_id}-${var.run_attempt}"
  location = var.location
  tags     = local.tags
}

resource "azurerm_kubernetes_cluster" "test" {
  name                = "bbb-stress"
  location            = azurerm_resource_group.test.location
  resource_group_name = azurerm_resource_group.test.name
  dns_prefix          = "bbb-stress-${var.run_id}"
  # The free tier is not meant for clusters of this size.
  sku_tier = "Standard"
  tags     = local.tags

  # Controller and cluster services. The bots get nodes of their own.
  default_node_pool {
    name       = "system"
    node_count = 1
    vm_size    = var.system_vm_size
  }

  identity {
    type = "SystemAssigned"
  }

  # The number of nodes is planned, so nothing may add or remove any during a test.
  node_provisioning_profile {
    mode = "Manual"
  }
  # By default, AKS replaces the nodes as soon as a new image is out.
  node_os_upgrade_channel = "None"

  network_profile {
    network_plugin      = "azure"
    network_plugin_mode = "overlay"
    # The load balancer only gives each node a small fixed number of outbound ports.
    outbound_type = "managedNATGateway"
    nat_gateway_profile {
      managed_outbound_ip_count = 1
    }
  }
}

resource "azurerm_kubernetes_cluster_node_pool" "bots" {
  name                  = "bots"
  kubernetes_cluster_id = azurerm_kubernetes_cluster.test.id
  vm_size               = var.bot_vm_size
  node_count            = var.bot_nodes
  # deploy/azure/plan.mjs relies on this value.
  max_pods    = 110
  node_labels = { "bbb-stress/pool" = "bots" }
  node_taints = ["bbb-stress/pool=bots:NoSchedule"]
  tags        = local.tags
}
