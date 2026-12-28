//go:build windows

package main

import (
	"encoding/binary"
	"fmt"
	"syscall"
	"unsafe"
)

const firmwareTableProviderRSMB uint32 = 0x52534D42 // 'RSMB'

var (
	modKernel32WinHW           = syscall.NewLazyDLL("kernel32.dll")
	procGetSystemFirmwareTable = modKernel32WinHW.NewProc("GetSystemFirmwareTable")
)

func detectHardwareUUID() string {
	if err := procGetSystemFirmwareTable.Find(); err != nil {
		return ""
	}
	size, _, _ := procGetSystemFirmwareTable.Call(
		uintptr(firmwareTableProviderRSMB),
		0,
		0,
		0,
	)
	if size < 8 || size > 4*1024*1024 {
		return ""
	}

	buf := make([]byte, size)
	written, _, _ := procGetSystemFirmwareTable.Call(
		uintptr(firmwareTableProviderRSMB),
		0,
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(size),
	)
	if written < 8 || written > size {
		return ""
	}
	buf = buf[:written]

	smbiosLen := int(binary.LittleEndian.Uint32(buf[4:8]))
	end := 8 + smbiosLen
	if end > len(buf) {
		end = len(buf)
	}

	off := 8
	for off+4 <= end {
		structType := buf[off]
		structLen := int(buf[off+1])
		if structLen < 4 || off+structLen > end {
			break
		}
		if structType == 1 && structLen >= 24 {
			// SMBIOS Type 1 (System Information) UUID bytes at offset 0x08..0x17.
			// First three fields are little-endian per SMBIOS 2.6+.
			u := buf[off+8 : off+24]
			uuidStr := fmt.Sprintf(
				"%02x%02x%02x%02x-%02x%02x-%02x%02x-%02x%02x-%02x%02x%02x%02x%02x%02x",
				u[3], u[2], u[1], u[0],
				u[5], u[4],
				u[7], u[6],
				u[8], u[9],
				u[10], u[11], u[12], u[13], u[14], u[15],
			)
			return normalizeHardwareUUID(uuidStr)
		}
		// Skip double-null-terminated string set following the formatted structure.
		p := off + structLen
		for p+1 < end && !(buf[p] == 0 && buf[p+1] == 0) {
			p++
		}
		off = p + 2
	}
	return ""
}
