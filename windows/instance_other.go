//go:build !windows

package main

func firstInstance() bool { return true }

func yieldForeground() {}
