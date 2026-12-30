//go:build !(linux && (amd64 || arm64))

package main

import "errors"

func sysvShmAlloc(_size int, _ownerUID, _ownerGID uint32, _hasOwnerUID bool) (int, []byte, error) {
	return -1, nil, errors.New("MIT-SHM не поддерживается на этой архитектуре")
}

func sysvShmRemove(_shmID int) {}

func sysvShmDetach(_data []byte) {}
