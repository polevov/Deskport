//go:build !windows

package main

import "os"

func detectHardwareUUID() string {
	candidates := []string{
		"/sys/class/dmi/id/product_uuid",
		"/sys/devices/virtual/dmi/id/product_uuid",
	}
	for _, path := range candidates {
		data, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		if normalized := normalizeHardwareUUID(string(data)); normalized != "" {
			return normalized
		}
	}
	return ""
}
