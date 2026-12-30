//go:build linux && (amd64 || arm64)

package main

import (
	"encoding/binary"
	"fmt"
	"os"
	"syscall"
	"unsafe"
)

const (
	sysvIPCPrivate = 0
	sysvIPCCreat   = 0o1000
	sysvIPCRmid    = 0
	sysvIPCSet     = 1
	sysvIPCStat    = 2
)

// sysvShmAlloc creates a SysV shared-memory segment and attaches it read-write.
// When running as root for a non-root Xorg session, ownership is transferred to ownerUID/ownerGID
// with mode 0600 so rootless Xorg can attach without opening the segment to other users.
func sysvShmAlloc(size int, ownerUID, ownerGID uint32, hasOwnerUID bool) (int, []byte, error) {
	if size <= 0 {
		return -1, nil, fmt.Errorf("некорректный размер SHM: %d", size)
	}
	id, _, errno := syscall.Syscall(
		syscall.SYS_SHMGET,
		sysvIPCPrivate,
		uintptr(size),
		sysvIPCCreat|0o600,
	)
	if errno != 0 {
		return -1, nil, fmt.Errorf("shmget(%d): %v", size, errno)
	}
	shmID := int(id)

	if os.Geteuid() == 0 && hasOwnerUID && ownerUID > 0 {
		// struct shmid64_ds is 112 bytes on linux/amd64 and linux/arm64; ipc64_perm starts at offset 0:
		// key(0..4), uid(4..8), gid(8..12), cuid(12..16), cgid(16..20), mode(20..22).
		var ds [256]byte
		if _, _, serr := syscall.Syscall(syscall.SYS_SHMCTL, uintptr(shmID), sysvIPCStat, uintptr(unsafe.Pointer(&ds[0]))); serr == 0 {
			binary.LittleEndian.PutUint32(ds[4:8], ownerUID)
			binary.LittleEndian.PutUint32(ds[8:12], ownerGID)
			binary.LittleEndian.PutUint16(ds[20:22], 0o600)
			_, _, _ = syscall.Syscall(syscall.SYS_SHMCTL, uintptr(shmID), sysvIPCSet, uintptr(unsafe.Pointer(&ds[0])))
		}
	}

	addr, _, errno := syscall.Syscall(syscall.SYS_SHMAT, uintptr(shmID), 0, 0)
	if errno != 0 || addr == ^uintptr(0) {
		_, _, _ = syscall.Syscall(syscall.SYS_SHMCTL, uintptr(shmID), sysvIPCRmid, 0)
		return -1, nil, fmt.Errorf("shmat(%d): %v", shmID, errno)
	}
	data := unsafe.Slice((*byte)(unsafe.Pointer(addr)), size)
	return shmID, data, nil
}

func sysvShmRemove(shmID int) {
	if shmID < 0 {
		return
	}
	_, _, _ = syscall.Syscall(syscall.SYS_SHMCTL, uintptr(shmID), sysvIPCRmid, 0)
}

func sysvShmDetach(data []byte) {
	if len(data) == 0 {
		return
	}
	_, _, _ = syscall.Syscall(syscall.SYS_SHMDT, uintptr(unsafe.Pointer(&data[0])), 0, 0)
}
