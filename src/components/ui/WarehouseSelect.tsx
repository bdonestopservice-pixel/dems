'use client'

import React, { useState, useRef, useEffect, useMemo } from 'react'
import { ChevronDown, Check, X } from 'lucide-react'
import { cn } from '@/lib/utils'

export interface WarehouseOption {
  id: string
  name?: string
}

interface WarehouseSelectProps {
  value: string
  onChange: (value: string) => void
  warehouses: Array<WarehouseOption | string>
  showAllOption?: boolean
  allLabel?: string
  placeholder?: string
  className?: string
  disabled?: boolean
  title?: string
}

export function WarehouseSelect({
  value,
  onChange,
  warehouses = [],
  showAllOption = true,
  allLabel = 'ทุกคลัง',
  placeholder = 'เลือกคลัง/สาขา',
  className = '',
  disabled = false,
  title = 'เลือกคลัง/สาขา',
}: WarehouseSelectProps) {
  const [isOpen, setIsOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)

  // Normalize warehouse options
  const options = useMemo(() => {
    const list: { id: string; label: string }[] = []
    if (showAllOption) {
      list.push({ id: 'all', label: allLabel })
    }
    for (const w of warehouses) {
      const id = typeof w === 'string' ? w : w.id
      const label = typeof w === 'string' ? w : w.name || w.id
      list.push({ id, label })
    }
    // If current value is not in the list, keep it visible
    if (value && value !== 'all' && !list.some((o) => o.id === value)) {
      list.push({ id: value, label: value })
    }
    return list
  }, [warehouses, showAllOption, allLabel, value])

  // Get display text for currently selected value
  const selectedLabel = useMemo(() => {
    if (!value || value === 'all') return allLabel
    const found = options.find((o) => o.id === value)
    return found ? found.label : value || placeholder
  }, [value, options, allLabel, placeholder])

  // Handle click outside & escape key
  useEffect(() => {
    if (!isOpen) return

    function handleClickOutside(event: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setIsOpen(false)
      }
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setIsOpen(false)
      }
    }

    document.addEventListener('mousedown', handleClickOutside)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [isOpen])

  return (
    <div ref={containerRef} className="relative w-full sm:w-auto sm:inline-block text-left" title={title}>
      {/* Trigger Button */}
      <button
        type="button"
        disabled={disabled}
        onClick={() => !disabled && setIsOpen(!isOpen)}
        className={cn(
          'relative w-full sm:w-auto inline-flex items-center justify-between gap-2 bg-white border text-sm sm:text-xs font-medium rounded-xl px-3.5 py-2.5 min-h-[40px] sm:min-h-0 shadow-2xs transition-all cursor-pointer select-none sm:min-w-[125px]',
          isOpen
            ? 'border-[#2E6FE0] ring-2 ring-[#2E6FE0]/20 text-[#16233D]'
            : 'border-[#E1E6EF] text-[#16233D] hover:border-[#CBD5E1] hover:bg-[#FAFBFC]',
          disabled && 'opacity-50 cursor-not-allowed bg-gray-50',
          className
        )}
      >
        <span className="truncate">{selectedLabel}</span>
        <ChevronDown
          size={15}
          className={cn(
            'text-[#5B6B85] transition-transform duration-200 flex-shrink-0',
            isOpen && 'rotate-180 text-[#2E6FE0]'
          )}
        />
      </button>

      {/* Desktop Floating Dropdown Menu */}
      {isOpen && (
        <>
          <div className="hidden sm:block absolute left-0 top-full mt-1.5 min-w-full w-max max-w-[260px] bg-white rounded-xl border border-[#E1E6EF] shadow-lg py-1 z-50 overflow-hidden animate-in fade-in zoom-in-95 duration-100">
            <div className="max-h-60 overflow-y-auto divide-y divide-[#F4F6FA]">
              {options.map((opt) => {
                const isSelected = value === opt.id || (!value && opt.id === 'all')
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => {
                      onChange(opt.id)
                      setIsOpen(false)
                    }}
                    className={cn(
                      'w-full flex items-center justify-between px-3.5 py-2 text-xs transition-colors text-left cursor-pointer select-none',
                      isSelected
                        ? 'bg-[#EEF3FC] text-[#2E6FE0] font-semibold'
                        : 'text-[#16233D] hover:bg-[#F4F6FA] font-medium'
                    )}
                  >
                    <span className="truncate">{opt.label}</span>
                    {isSelected && (
                      <Check size={14} className="text-[#2E6FE0] flex-shrink-0 ml-2" />
                    )}
                  </button>
                )
              })}
            </div>
          </div>

          {/* Mobile Bottom Sheet */}
          <div
            className="sm:hidden fixed inset-0 bg-[#16233D]/40 backdrop-blur-[1px] z-50"
            onClick={() => setIsOpen(false)}
          />
          <div className="sm:hidden fixed inset-x-0 bottom-0 z-50 bg-white rounded-t-2xl shadow-2xl border-t border-[#E1E6EF] max-h-[75vh] flex flex-col">
            <div className="flex justify-center pt-2.5 pb-1">
              <div className="w-10 h-1 rounded-full bg-[#CBD5E1]" />
            </div>
            <div className="flex items-center justify-between px-4 py-2.5 border-b border-[#E1E6EF]">
              <span className="text-sm font-bold text-[#16233D]">{title}</span>
              <button
                type="button"
                onClick={() => setIsOpen(false)}
                className="p-1.5 rounded-lg text-[#5B6B85] hover:bg-[#F4F6FA]"
                aria-label="ปิด"
              >
                <X size={18} />
              </button>
            </div>
            <div className="overflow-y-auto divide-y divide-[#F4F6FA] pb-6">
              {options.map((opt) => {
                const isSelected = value === opt.id || (!value && opt.id === 'all')
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => {
                      onChange(opt.id)
                      setIsOpen(false)
                    }}
                    className={cn(
                      'w-full flex items-center justify-between px-4 py-3.5 text-sm transition-colors text-left select-none',
                      isSelected
                        ? 'bg-[#EEF3FC] text-[#2E6FE0] font-semibold'
                        : 'text-[#16233D] active:bg-[#F4F6FA] font-medium'
                    )}
                  >
                    <span className="truncate">{opt.label}</span>
                    {isSelected && (
                      <Check size={18} className="text-[#2E6FE0] flex-shrink-0 ml-3" />
                    )}
                  </button>
                )
              })}
            </div>
          </div>
        </>
      )}
    </div>
  )
}

