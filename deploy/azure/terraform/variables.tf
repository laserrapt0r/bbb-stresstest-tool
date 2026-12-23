variable "run_id" {
  description = "Id of the pipeline run. Part of the names and a tag, so the deletion finds the group."
  type        = string
}

variable "run_attempt" {
  type    = string
  default = "1"
}

variable "expires" {
  description = "Unix time after which the cleanup workflow deletes everything."
  type        = number
}

variable "location" {
  type    = string
  default = "germanywestcentral"
}

variable "bot_vm_size" {
  type = string
}

variable "system_vm_size" {
  type = string
}

variable "bot_nodes" {
  type = number
}
