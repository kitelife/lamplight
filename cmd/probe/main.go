//go:build !js

// A minimal probe: can this environment run a mygo app with a window?
package main

import (
	"context"
	"fmt"
	"time"

	"github.com/egoist/mygo"
)

func main() {
	fmt.Println("probe: starting")
	mygo.App.OnWindowAllClosed(func() {})
	done := make(chan struct{})
	mygo.App.WhenReady(func() {
		go func() {
			w := mygo.NewWindow(mygo.WindowOptions{URL: "about:blank", Hidden: true, Title: "probe"})
			fmt.Println("probe: window created")
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			v, err := w.Page().EvalContext(ctx, "6*7")
			cancel()
			fmt.Printf("probe: eval = %v, err = %v\n", v, err)
			w.Destroy()
			close(done)
		}()
	})
	go func() {
		select {
		case <-done:
		case <-time.After(15 * time.Second):
			fmt.Println("probe: TIMEOUT — the app never became ready")
		}
		time.Sleep(time.Second)
		mygo.App.Quit()
	}()
	if err := mygo.App.Run(); err != nil {
		fmt.Println("probe: run error:", err)
	}
	fmt.Println("probe: done")
}
